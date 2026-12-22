import { randomUUID } from 'node:crypto'
import type { AIConfigInput, AIRequestOptions, ChatMessage, StreamEvent } from '../../src/main/ai-harness/types.js'
import type { Conversation } from '../../src/main/settings/chat-history.js'
import type { DesktopQuickChat } from '../../src/shared/desktop-notifications.js'

interface QuickChatHost {
  provider(): AIConfigInput | undefined
  stream(messages: ChatMessage[], options: AIRequestOptions): AsyncIterable<StreamEvent>
  save(conversation: Conversation): Promise<void>
  updated(): void
  finished(conversation: Conversation, failed: boolean): void
  label(kind: 'title' | 'provider' | 'failure' | 'storage'): string
}

/**
 * Panel lifetime is intentionally independent from stream lifetime. Only a
 * thread created here can be continued here. Handing it to the full composer
 * ends our ownership, so a stale panel can never overwrite a normal chat.
 */
export class DesktopQuickSession {
  private host: QuickChatHost
  private state?: DesktopQuickChat
  private conversation?: Conversation
  private active?: AbortController
  private flush?: ReturnType<typeof setTimeout>
  private retryWrite?: () => Promise<void>

  constructor (host: QuickChatHost) { this.host = host }

  get snapshot (): DesktopQuickChat | undefined { return this.state }

  rename (id: string, title: string): void {
    if (this.conversation?.id !== id) return
    this.conversation.title = title
    this.conversation.manualTitle = true
  }

  release (id?: string): void {
    if (id !== undefined && this.state?.id !== id) return
    this.active?.abort()
    this.active = undefined
    clearTimeout(this.flush)
    this.flush = undefined
    this.retryWrite = undefined
    this.state = undefined
    this.conversation = undefined
  }

  retrySave (id: string, turnId: string): void {
    const state = this.state
    if (!state?.unsaved || state.running || state.id !== id || state.turnId !== turnId || !this.retryWrite) {
      throw new Error('Invalid quick chat save request')
    }
    const write = this.retryWrite
    this.retryWrite = undefined
    state.running = true
    delete state.error
    this.host.updated()
    void write()
  }

  send (input: string, id?: string): void {
    if (typeof input !== 'string' || !input.trim() || input.length > 8000 || this.state?.running || this.state?.unsaved ||
      (id !== undefined && (!id || id !== this.state?.id))) throw new Error('Invalid quick chat request')
    const text = input.trim()
    const provider = this.host.provider()
    const now = new Date().toISOString()
    const conversation: Conversation = (id && this.conversation) || {
      id: 'quick-' + randomUUID(), title: text.replace(/\s+/g, ' ').slice(0, 40),
      createdAt: now, updatedAt: now, authMode: 'strict', messages: []
    }
    if (id && this.state?.error) {
      // Failed attempts are editable drafts. Retrying replaces that turn.
      conversation.messages.splice(-2)
      if (!conversation.messages.length && !conversation.manualTitle) conversation.title = text.replace(/\s+/g, ' ').slice(0, 40)
    }
    const controller = new AbortController()
    this.active = controller
    this.conversation = conversation
    conversation.providerId = provider?.providerId
    conversation.selectedModel = provider?.model
    const turnId = randomUUID()
    conversation.messages.push({ id: turnId, role: 'user', content: text })
    const state: DesktopQuickChat = {
      id: conversation.id, turnId, running: true,
      messages: conversation.messages.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', text: String(m.content) }))
    }
    this.state = state
    void this.run(controller, provider, state, conversation)
  }

  private async run (controller: AbortController, provider: AIConfigInput | undefined, state: DesktopQuickChat, conversation: Conversation) {
    const { signal } = controller
    const reply = { role: 'assistant' as const, text: '' }
    const history = state.messages.map(m => ({ role: m.role, content: m.text }))
    state.messages.push(reply)
    let complete = false
    try {
      if (!provider?.model || !provider.providerId) throw new Error('Missing provider')
      for await (const event of this.host.stream(history, {
        // This runs in Rust's isolated, host-history mode. The only durable
        // history is the same conversation store the full window reads.
        sideChat: true, conversationId: state.id, providerConfig: provider, abortSignal: signal,
        targetProjectId: null, codingMode: false, planModeActive: false, computerUseEnabled: false,
        authMode: 'strict', inheritActiveSkills: false, allowedMcpServerIds: [], memoryQuery: '',
        allowedToolNames: ['__quick_ask_no_tools__'],
        systemPromptSections: ['You are in WorldBase quick chat. Answer concisely in the user’s language. This is a text-only conversation. No tools, project or desktop access are available.']
      })) {
        if (signal.aborted) return
        if (event.type === 'error') throw new Error('Chat failed')
        if (event.type === 'reset') reply.text = ''
        else if (event.type === 'token') reply.text += event.content
        else if (event.type === 'done') {
          const content = event.message.content
          const final = typeof content === 'string' ? content : content.filter(p => p.type === 'text').map(p => p.text).join('\n')
          if (final) reply.text = final
          complete = Boolean(reply.text.trim())
        } else continue
        if (!this.flush) this.flush = setTimeout(() => {
          this.flush = undefined
          if (!signal.aborted) this.host.updated()
        }, 65)
      }
    } catch {
      complete = false
    }
    if (signal.aborted) return
    clearTimeout(this.flush)
    this.flush = undefined
    // Avoid leaking raw errors, provider endpoints or command arguments.
    const failure = complete ? '' : this.host.label(provider?.model ? 'failure' : 'provider')
    conversation.updatedAt = new Date().toISOString()
    conversation.messages.push({
      id: randomUUID(), role: 'assistant', content: failure || reply.text,
      ...(failure ? { blocks: [{ id: randomUUID(), kind: 'error' as const, message: failure }] } : {})
    })
    this.active = undefined
    await this.persist(state, conversation, failure)
  }

  private async persist (state: DesktopQuickChat, conversation: Conversation, failure: string): Promise<void> {
    try {
      // The catalog write may be debounced beyond the start of a follow-up.
      await this.host.save(structuredClone(conversation))
    } catch {
      if (this.state !== state) return
      // Retain the exact turn and its model outcome until the local write succeeds.
      this.retryWrite = () => this.persist(state, conversation, failure)
      state.unsaved = true
      state.running = false
      state.error = this.host.label('storage')
      this.host.updated()
      return
    }
    if (this.state !== state) return
    delete state.unsaved
    if (failure) {
      state.error = failure
      state.messages.pop()
    }
    state.running = false
    this.host.finished(conversation, Boolean(failure))
  }
}
