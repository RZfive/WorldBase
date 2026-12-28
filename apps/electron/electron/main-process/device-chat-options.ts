import { createHash } from 'node:crypto'
import type { Conversation, ConversationListEntry } from '../../src/main/settings/chat-history.js'
import { conversationGroupingProject } from '../../src/shared/conversation-metadata.js'
import { eligible } from '../../src/main/settings/web-chat-history.js'

export type DeviceSource = {
  projects(): Promise<Array<{ id: string, name: string }>>
  models(): Array<{ providerId: string, provider: string, model: string }>
}
type ProjectFields = Pick<Conversation, 'projectId' | 'targetProjectId' | 'workspaceRootName' | 'workspaceRootPath'>
export type DeviceProject = ProjectFields & { key: string, title: string }
type Model = ReturnType<DeviceSource['models']>[number]
export type DeviceSelection = { project?: DeviceProject, model?: Model }

const key = (value: string) => createHash('sha256').update(value).digest('hex')
const projectKey = (row: ProjectFields) => {
  const id = conversationGroupingProject(row)
  if (id) return key(id)
  if (row.workspaceRootPath) return key('folder\0' + row.workspaceRootPath)
}
const modelKey = (item: Model) => key(JSON.stringify([item.providerId, item.model]))
const basename = (name?: string) => name?.split(/[\\/]/u).filter(Boolean).at(-1)
const title = (name?: string) => basename(name)?.trim() || '项目'
const label = (value: string) => /(?:^[\\/]|^[a-z]:[\\/]|:\/\/)/i.test(value) ? title(value) : value

// Devices get labels; even the identifiers below are replaced again with
// per-grant handles by the native transport. Folder paths stay in this process.
export class DeviceOptions {
  private readonly projects = new Map<string, DeviceProject>()
  private readonly models = new Map<string, Model>()
  private readonly scope?: string
  private readonly projectLabels = new Set<string>()
  private uniqueLabel (used: Set<string>, base: string) {
    let name = base
    for (let n = 2; used.has(name); n++) name = base + ' (' + n + ')'
    used.add(name)
    return name
  }

  constructor (scope: unknown, projects: Awaited<ReturnType<DeviceSource['projects']>>, models: Model[]) {
    if (scope != null && (typeof scope !== 'string' || !/^[a-f\d]{64}$/.test(scope))) throw new Error('Invalid project scope')
    this.scope = scope ?? undefined
    for (const { id, name } of projects) {
      if (!id || (this.scope && this.scope !== key(id)) || this.projects.has(key(id))) continue
      const display = this.uniqueLabel(this.projectLabels, title(name))
      this.projects.set(key(id), { key: key(id), title: display, projectId: id, targetProjectId: id })
    }
    const used = new Set<string>()
    const providers = new Map<string, string>()
    for (const item of models) {
      if (!item.model || !item.providerId) continue
      const provider = providers.get(item.providerId) ?? this.uniqueLabel(used, label(item.provider) || '供应商')
      providers.set(item.providerId, provider)
      this.models.set(modelKey(item), { provider, providerId: item.providerId, model: item.model })
    }
  }

  includeFolders (rows: ConversationListEntry[]) {
    if (this.scope) return
    for (const row of rows) {
      if (!eligible(row) || !row.workspaceRootPath || conversationGroupingProject(row)) continue
      const id = projectKey(row)!
      if (this.projects.has(id)) continue
      const name = title(row.workspaceRootName || row.workspaceRootPath)
      const display = this.uniqueLabel(this.projectLabels, name)
      this.projects.set(id, { key: id, title: display, workspaceRootName: name, workspaceRootPath: row.workspaceRootPath })
    }
  }

  permits (row: ProjectFields) {
    // A sidebar grouping must never reveal a turn locked to another project.
    return !this.scope || (projectKey(row) === this.scope &&
      (!row.targetProjectId || key(row.targetProjectId) === this.scope) && !row.workspaceRootPath)
  }

  describe (row: ProjectFields) {
    const project = projectKey(row)
    const name = project ? this.projects.get(project)?.title || title(row.workspaceRootName || row.workspaceRootPath) : undefined
    return { project, projectName: name }
  }

  modelLabel (providerId?: string, model?: string) {
    const choice = [...this.models.values()].find(v => v.providerId === providerId && v.model === model)
    return { model: model ? label(model) : undefined, provider: choice && label(choice.provider) }
  }

  page<T> (rows: T[], offset: unknown) {
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid catalog offset')
    const page = rows.slice(offset, offset + 30)
    const next = offset + page.length
    return { page, next: next < rows.length ? next : null, total: rows.length }
  }

  choices (kind: unknown, offset: unknown, current?: { providerId?: string, model?: string }) {
    const choices = kind === 'projects'
      ? [...this.projects.values()].map(p => ({ id: p.key, title: p.title, selected: this.scope === p.key }))
      : [...this.models].map(([id, m]) => ({
          id, title: label(m.model), provider: label(m.provider),
          selected: current?.providerId === m.providerId && current?.model === m.model
        }))
    const { page, next } = this.page(choices, offset)
    return { choices: page, next }
  }

  filter (id: unknown) {
    if (id == null) return this.scope
    return typeof id === 'string' && this.projects.has(id) ? id : false
  }

  resolve (input: Record<string, unknown>, prior?: ProjectFields | null): DeviceSelection | { reason: string } {
    if (prior && input.project != null) return { reason: 'changed' }
    const projectId = prior ? projectKey(prior) : this.filter(input.project)
    if (projectId === false) return { reason: 'project' }
    const project = projectId ? this.projects.get(projectId) : undefined
    if (projectId && !project && (this.scope || !prior)) return { reason: 'project' }
    const model = typeof input.model === 'string' ? this.models.get(input.model) : undefined
    if (!model && input.model != null) return { reason: 'provider' }
    return { model, project }
  }
}
