import { createHash, randomUUID } from 'node:crypto'
import { USER_ABORT_MESSAGE } from '../../src/main/ai-harness/abort-utils.js'
import type { AIConfigInput, AIRequestOptions, ChatMessage as Prompt, StreamEvent } from '../../src/main/ai-harness/types.js'
import type { ChatHistoryStore, ChatMessage, Conversation, ConversationListEntry } from '../../src/main/settings/chat-history.js'
import { eligible, plain, projectHistory, visible, type Text, type WebHistory } from '../../src/main/settings/web-chat-history.js'
import { isCompanionThread } from '../../src/shared/companion.js'
import { DeviceOptions, type DeviceProject, type DeviceSource, type DeviceSelection } from './device-chat-options.js'

type Status = 'idle' | 'running' | 'failed' | 'completed' | 'stopped'
type PartialTurn = { user: string, answer: string }
interface Services {
  devices?: DeviceSource
  history(): Pick<ChatHistoryStore, 'readWebChat' | 'list' | 'save' | 'appendIfCurrent'>
  provider(id?: string, model?: string): AIConfigInput | undefined
  stream(messages: Prompt[], options: AIRequestOptions): AsyncIterable<StreamEvent>
  changed(id: string): void
  desktopRun(id: string): { sessionId: string, text?: PartialTurn } | undefined
  streamId(session: string, id: string): string | undefined
}
type Run = {
  sessionId: string
  turn: PartialTurn
  controller: AbortController
  added: ChatMessage[]
}
type Cursor = { index: number, offset: number }

/** Reflect only the visible part of an ordinary native stream. The first
 * question already lives in the saved display blocks. */
export function updateWebTurn (turn: PartialTurn, event: { type: string; content?: unknown }) {
  if (event.type === 'token' && typeof event.content === 'string') {
    turn.answer = (turn.answer + event.content).slice(-65_536)
  } else if (event.type === 'reset') {
    turn.answer = ''
  } else if (event.type === 'steered' && typeof event.content === 'string') {
    turn.user = event.content
    turn.answer = ''
  }
}

// Walk backwards over the visible messages, splitting long turns at Unicode
// boundaries. Account for JSON escaping, not just the length of the string.
export function textPage (source: Text[], before?: Cursor | null) {
  let index = before ? before.index : source.length
  if (!Number.isSafeInteger(index) || index < 0 || index > source.length ||
    (before && (!Number.isSafeInteger(before.offset) || before.offset < 0 ||
      before.offset > (source[index]?.text.length ?? 0)))) return null
  let end = before?.offset ?? 0
  const messages = []
  let free = 32_000
  while ((index > 0 || end > 0) && free > 256 && messages.length < 40) {
    if (!end) end = source[--index].text.length
    const { role, text } = source[index]
    let start = Math.max(0, end - Math.min(24_000, free - 96))
    while (start < end && Buffer.byteLength(JSON.stringify(text.slice(start, end))) + 96 > free) {
      start = Math.ceil((start + end) / 2)
    }
    if (start > 0 && /[\udc00-\udfff]/.test(text[start])) start++
    if (start >= end) break
    const message = { index, offset: start, role, text: text.slice(start, end) }
    messages.unshift(message)
    free -= Buffer.byteLength(JSON.stringify(message)) + 1
    end = start
    if (start > 0) break
  }
  return { messages, before: index > 0 || end > 0 ? { index, offset: end } : null }
}

export class WebConversations {
  private readonly host: Services
  private readonly runs = new Map<string, Run>()
  private readonly starting = new Set<string>()
  private readonly results = new Map<string, { status: Status, updatedAt: string }>()
  private projects: Awaited<ReturnType<DeviceSource['projects']>> = []
  constructor (host: Services) { this.host = host }

  busy (id: string) { return this.starting.has(id) || this.runs.has(id) }

  private summary (row: Pick<ConversationListEntry, 'id' | 'title' | 'updatedAt'>, preparing = false) {
    const desktop = this.host.desktopRun(row.id)
    const session = this.runs.get(row.id)?.sessionId || desktop?.sessionId
    const last = this.results.get(row.id)
    const status: Status = session || (!preparing && this.starting.has(row.id)) ? 'running'
      : last && last.updatedAt === row.updatedAt ? last.status : 'idle'
    return {
      id: row.id, title: row.title.slice(0, 160), status,
      streamId: session ? this.host.streamId(session, row.id) : undefined
    }
  }

  private snapshot (row: WebHistory, preparing = false) {
    const { status, streamId } = this.summary(row, preparing)
    const own = this.runs.get(row.id)
    const live = own?.turn ?? this.host.desktopRun(row.id)?.text
    const messages = row.messages.slice()
    if (own) messages.push(...visible(own.added))
    if (live) {
      const user = plain(live.user)
      if (user && !own && messages.slice().reverse().find(m => m.role === 'user')?.text !== user) {
        messages.push({ role: 'user', text: user })
      }
      if (live.answer) {
        const text = plain(live.answer)
        const last = messages.at(-1)
        if (last?.role === 'assistant' && !own && text.startsWith(last.text)) messages[messages.length - 1] = { ...last, text }
        else messages.push({ role: 'assistant', text })
      }
    }
    const state = status === 'idle' ? row.outcome ?? (messages.at(-1)?.role === 'assistant' ? 'completed' : 'idle') : status
    const revision = createHash('sha256').update(JSON.stringify([
      row.updatedAt, row.title, row.providerId, row.selectedModel, row.count, row.lastId, state, streamId, messages,
      row.projectId, row.targetProjectId, row.workspaceRootPath
    ])).digest('hex')
    return { messages, status: state, streamId, revision }
  }

  private async current (id: string) {
    if (!/^[a-z0-9_-]{1,256}$/i.test(id) || isCompanionThread(id)) return null
    const row = await this.host.history().readWebChat(id)
    return row?.id === id ? row : null
  }

  async request (input: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    return this.execute(input)
  }

  // Native provenance, project scope and grant checks originate in the
  // task link. The legacy browser request above cannot opt itself in.
  async deviceRequest (input: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const source = this.host.devices
    if (!source) return null
    if (input.op !== 'read') this.projects = await source.projects().catch(() => [])
    const options = new DeviceOptions(input.scope, this.projects, source.models())
    if (input.op === 'choices' && input.kind === 'models') return options.choices('models', input.offset, this.host.provider())
    if (input.op === 'catalog' || input.op === 'choices' || (input.op === 'send' && input.project != null)) {
      const rows = (await this.host.history().list()).filter(eligible)
      options.includeFolders(rows)
      if (input.op === 'choices') return input.kind === 'projects' ? options.choices('projects', input.offset) : null
      if (input.op === 'catalog') {
        const filter = options.filter(input.project)
        if (filter === false) return null
        const query = typeof input.search === 'string' ? input.search.toLowerCase().trim() : ''
        const chats = rows.filter(row => options.permits(row) && (!query || row.title.toLowerCase().includes(query)))
          .map(row => this.deviceSummary(row, options))
          .filter(row => !filter || row.project === filter)
          .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
        const { page, total, next } = options.page(chats, input.offset)
        const selected = options.resolve(input)
        const provider = this.host.provider()
        const names = options.modelLabel(provider?.providerId, provider?.model)
        return { chats: page, total, next, projectName: 'project' in selected ? selected.project?.title : undefined,
          defaultProvider: names.provider, defaultModel: names.model }
      }
    }
    return this.execute(input, options)
  }

  private deviceSummary (row: WebHistory | ConversationListEntry, options: DeviceOptions) {
    return { ...this.summary(row), ...options.describe(row), updatedAt: Math.max(0, Date.parse(row.updatedAt) || 0) }
  }

  private async execute (input: Record<string, unknown>, phone?: DeviceOptions): Promise<Record<string, unknown> | null> {
    if (input.op === 'catalog') {
      const rows = (await this.host.history().list()).filter(eligible)
      const chats = rows.map(row => this.summary(row))
        .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
      return { chats: chats.slice(0, 40), truncated: chats.length > 40 }
    }
    if (input.op === 'read' && typeof input.id === 'string') {
      const row = await this.current(input.id)
      if (!row || (phone && !phone.permits(row))) return null
      const { messages, ...snapshot } = this.snapshot(row)
      const page = textPage(messages, input.before as Cursor | null)
      if (!page) return null
      const details = phone ? { title: row.title, ...phone.describe(row), ...phone.modelLabel(row.providerId, row.selectedModel) } : {}
      return { ...page, ...snapshot, ...details, writable: snapshot.status !== 'running' }
    }
    if (input.op !== 'send' || typeof input.text !== 'string' || !input.text.trim() || plain(input.text) !== input.text ||
      Array.from(input.text).length > (phone ? 4000 : 1000) || (input.id !== undefined && typeof input.id !== 'string')) return null
    const id = input.id ?? ((phone && !input.browser ? 'phone-' : 'web-') + randomUUID())
    if (isCompanionThread(id)) return null
    if (this.busy(id) || this.host.desktopRun(id) || this.runs.size + this.starting.size >= 4) return { reason: 'busy' }
    // Recheck after each asynchronous boundary. There is never a queued
    // future command or an automatic rerun after losing the acknowledgement.
    this.starting.add(id)
    try {
      const prior = input.id !== undefined ? await this.current(id) : null
      if (input.id !== undefined) {
        if (!prior || this.host.desktopRun(id) || (phone && !phone.permits(prior))) return { reason: 'changed' }
        const current = this.snapshot(prior, true)
        if (current.revision !== input.revision) return { reason: 'changed' }
      }
      const selected = phone?.resolve(input, prior) ?? {}
      if ('reason' in selected) return selected
      const { model, project }: DeviceSelection = selected
      const requestedProvider = model?.providerId ?? prior?.providerId
      const requestedModel = model?.model ?? prior?.selectedModel
      const provider = this.host.provider(requestedProvider, requestedModel)
      if (!provider?.model || !provider.providerId || (requestedProvider && requestedProvider !== provider.providerId) ||
        (requestedModel && requestedModel !== provider.model)) return { reason: 'provider' }
      const now = new Date().toISOString()
      const text = input.text.trim()
      const user: ChatMessage = { id: randomUUID(), role: 'user', content: text,
        blocks: [{ id: randomUUID(), kind: 'content', content: text }] }
      let row: WebHistory
      if (prior) {
        const selection = model && { providerId: model.providerId, selectedModel: model.model }
        const saved = await this.host.history().appendIfCurrent(prior.id, prior.updatedAt, prior.count, prior.lastId, [user], undefined, selection)
        if (!saved) return { reason: 'changed' }
        row = { ...prior, ...selection, updatedAt: saved.updatedAt, count: prior.count + 1, lastId: user.id,
          outcome: undefined, messages: [...prior.messages, { role: 'user', text }] }
      } else {
        const created: Conversation = {
          id, title: Array.from(text.replace(/\s+/g, ' ')).slice(0, 50).join(''), messages: [user],
          createdAt: now, updatedAt: now, authMode: 'strict',
          ...(project?.projectId ? { projectId: project.projectId, targetProjectId: project.projectId } : {}),
          ...(project?.workspaceRootPath ? { workspaceRootPath: project.workspaceRootPath, workspaceRootName: project.workspaceRootName } : {}),
          providerId: provider.providerId, selectedModel: provider.model
        }
        const saved = await this.host.history().save(created)
        row = projectHistory({ ...created, updatedAt: saved.updatedAt })
      }
      const run: Run = {
        sessionId: (phone && !input.browser ? 'phone-turn-' : 'web-turn-') + randomUUID(), controller: new AbortController(),
        turn: { user: text, answer: '' }, added: []
      }
      this.runs.set(id, run)
      this.host.changed(id)
      // A sidebar grouping alone cannot grant access to the project's files.
      const bound = !prior || (!prior.workspaceRootPath && prior.targetProjectId === project?.targetProjectId)
      void this.generate(row, run, provider, input.browser === true || !bound ? undefined : project)
      return phone ? this.deviceSummary(row, phone) : this.summary(row)
    } finally {
      this.starting.delete(id)
    }
  }

  private append (row: WebHistory, messages: ChatMessage[], outcome?: ChatMessage['webReplyStatus']) {
    return this.host.history().appendIfCurrent(row.id, row.updatedAt, row.count, row.lastId, messages, outcome)
  }

  private async generate (row: WebHistory, run: Run, provider: AIConfigInput, project?: DeviceProject) {
    const { id } = row
    const { signal } = run.controller
    let status: Status = 'failed'
    try {
      const history: Prompt[] = row.messages.map(m => ({ role: m.role, content: m.text }))
      // Folder groupings do not bind a filesystem. A managed application
      // selected on a phone can use just its two read-only project tools.
      const target = project?.targetProjectId
      for await (const event of this.host.stream(history, {
        sessionId: run.sessionId, conversationId: id, sideChat: true,
        providerConfig: { ...provider, enableThinking: false }, abortSignal: signal,
        targetProjectId: target ?? null, workspaceRoot: null, allowedProjectIds: target ? [target] : [],
        codingMode: false, computerUseEnabled: false, authMode: 'strict', memoryQuery: '', memoryScopes: [],
        persistentReasoning: false, subagents: { mode: 'off', maxParallel: 1 },
        inheritActiveSkills: false, allowedMcpServerIds: [],
        allowedToolNames: target ? ['list_project_files', 'read_project_file'] : ['__electron_policy_denied_all_tools__'],
        deniedToolNames: ['search_tools'],
        systemPromptSections: [target
          ? 'Respond in the user’s language. You may inspect only this WorldBase project, read-only. Use project_id ' + JSON.stringify(target) + '.'
          : 'Reply to this WorldBase text conversation in the user’s language. No tools, files or desktop controls are available.']
      })) {
        if (signal.aborted) break
        if (event.type === 'error') {
          if (event.error === USER_ABORT_MESSAGE) status = 'stopped'
          break
        }
        if (event.type === 'token') run.turn.answer += event.content
        if (event.type === 'reset') run.turn.answer = ''
        if (event.type === 'steered') {
          run.added.push({ id: randomUUID(), role: 'user', content: event.content })
          run.turn.answer = ''
        }
        if (event.type === 'done') {
          run.turn.answer = plain(event.message.content) || run.turn.answer
          status = run.turn.answer.trim() ? 'completed' : 'failed'
          break
        }
      }
    } catch (error) {
      // Error text from a provider may contain private configuration.
      if (error instanceof Error && error.message === USER_ABORT_MESSAGE) status = 'stopped'
    } finally {
      if (signal.aborted) status = 'stopped'
      const added = [...run.added]
      if (run.turn.answer.trim()) added.push({ id: randomUUID(), role: 'assistant', content: run.turn.answer })
      let updatedAt = row.updatedAt
      try {
        const outcome = status === 'stopped' || status === 'failed' ? status : undefined
        if (added.length || outcome) {
          const saved = await this.append(row, added, outcome)
          if (saved) updatedAt = saved.updatedAt
          else status = 'failed'
        }
      } catch { status = 'failed' }
      this.runs.delete(id)
      this.results.delete(id)
      this.results.set(id, { status, updatedAt })
      if (this.results.size > 80) this.results.delete(this.results.keys().next().value!)
      this.host.changed(id)
    }
  }
}
