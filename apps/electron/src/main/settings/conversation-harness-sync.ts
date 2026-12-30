import type { ChatMessage, ChatMessageContent, Conversation, ConversationListEntry, ToolRun } from './chat-history.js'
import { isCompanionThread } from '../../shared/companion.js'

/** Minimal message shape accepted by Rust's conversation.sync normalization. */
export interface CatalogSyncMessage {
  role: 'user' | 'assistant' | 'system'
  content: string | Array<
    | { type: 'text'; text: string }
    | { type: 'image_url'; image_url: { url: string } }
  >
}

export interface ConversationCatalogSyncClient {
  syncCatalogConversation (input: {
    id: string
    title: string
    updatedAt?: string
    messages: CatalogSyncMessage[]
  }): Promise<void>
  pruneConversationCatalog (ids: string[]): Promise<unknown>
}

export interface ConversationCatalogHistory {
  list (): Promise<ConversationListEntry[]>
  get (id: string): Promise<Conversation | null>
}

export interface ConversationCatalogSyncResult {
  total: number
  synced: number
  skipped: number
  failed: number
  pruned: boolean
}

const SUPPORTED_IMAGE_URL = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i

function contentText (content: ChatMessageContent | undefined): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part?.type === 'text')
    .map(part => part.text || '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function toolRunText (run: ToolRun | undefined): string {
  if (!run || typeof run.name !== 'string' || !run.name.trim()) return ''
  const details: string[] = []
  const addDetail = (value: unknown) => {
    if (typeof value !== 'string') return
    const text = value.trim()
    if (text && !details.includes(text)) details.push(text)
  }
  addDetail(run.summary)
  addDetail(run.filePath)
  for (const entry of Array.isArray(run.progress) ? run.progress : []) {
    addDetail(entry?.detail)
    if (!entry?.detail) addDetail(entry?.stage)
  }
  return `[tool] ${run.name.trim()}${details.length ? ` ${details.join(' ')}` : ''}`
}

function messageText (message: ChatMessage): string {
  const parts: string[] = []
  const push = (value: string | undefined) => {
    const text = (value || '').trim()
    if (text && !parts.includes(text)) parts.push(text)
  }
  push(contentText(message.content))
  for (const block of message.blocks || []) {
    switch (block.kind) {
      case 'content':
        push(contentText(block.content))
        break
      case 'tool':
        push(toolRunText(block.toolRun))
        break
      case 'attachment':
        push(`[attachment: ${block.fileName}]${block.previewText ? ` ${block.previewText}` : ''}`)
        break
      case 'error':
        push(`[error] ${block.message}`)
        break
      case 'auth_request':
        push(`[authorization] ${block.title}${block.detail ? ` ${block.detail}` : ''}`)
        break
      case 'web_search':
        push(`[web search] ${block.query}`)
        break
      case 'web_fetch':
        push(`[web fetch] ${block.result?.final_url || block.result?.url || block.result?.title || block.query || ''} ${block.result?.title || ''}`)
        break
    }
  }
  // Legacy snapshots carry tool runs on the message instead of in blocks.
  for (const run of Array.isArray(message.toolRuns) ? message.toolRuns : []) {
    push(toolRunText(run))
  }
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function extractConversationImages (message: ChatMessage): string[] {
  const urls: string[] = []
  const add = (value: unknown) => {
    if (typeof value !== 'string' || !SUPPORTED_IMAGE_URL.test(value)) return
    if (value.slice(value.indexOf(',') + 1).trim().length === 0) return
    if (!urls.includes(value)) urls.push(value)
  }
  if (Array.isArray(message.content)) {
    for (const part of message.content) add(part?.image_url?.url)
  }
  if (Array.isArray(message.blocks)) {
    for (const block of message.blocks) {
      if (block?.kind !== 'content' || !Array.isArray(block.content)) continue
      for (const part of block.content) add(part?.image_url?.url)
    }
  }
  return urls
}

/** Convert one persisted Electron chat message into a Rust sync message.
 * Text blocks are flattened for transcript search; supported image data URLs
 * are preserved as multimodal parts so `view_image` can read them later. */
export function buildCatalogSyncMessage (message: ChatMessage): CatalogSyncMessage | null {
  if (!message || typeof message !== 'object') return null
  const speaker = typeof message.speakerName === 'string' ? message.speakerName.trim() : ''
  let text = [speaker, messageText(message)].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  const images = extractConversationImages(message)
  if (!text && images.length === 0) return null
  const role: CatalogSyncMessage['role'] = message.role === 'assistant'
    ? 'assistant'
    : message.role === 'system' || message.role === 'developer'
      ? 'system'
      : 'user'
  const content: CatalogSyncMessage['content'] = images.length > 0
    ? [
        ...(text ? [{ type: 'text' as const, text }] : []),
        ...images.map(url => ({ type: 'image_url' as const, image_url: { url } }))
      ]
    : text
  return { role, content }
}

export interface ConversationCatalogSyncPayload {
  id: string
  title: string
  updatedAt?: string
  messages: CatalogSyncMessage[]
}

export function buildConversationCatalogSyncPayload (
  conversation: Conversation,
  fallbackTitle?: string,
  fallbackUpdatedAt?: string
): ConversationCatalogSyncPayload {
  const messages = (Array.isArray(conversation.messages) ? conversation.messages : [])
    .map(buildCatalogSyncMessage)
    .filter((message): message is CatalogSyncMessage => message !== null)
  const title = typeof conversation.title === 'string' && conversation.title.trim()
    ? conversation.title.trim()
    : (typeof fallbackTitle === 'string' && fallbackTitle.trim() ? fallbackTitle.trim() : '新对话')
  const updatedAt = conversation.updatedAt || fallbackUpdatedAt
  return {
    id: typeof conversation.id === 'string' ? conversation.id.trim() : '',
    title,
    ...(updatedAt ? { updatedAt } : {}),
    messages
  }
}

/** Mirror one saved conversation immediately without touching the rest of the
 * catalog. Frequent chat saves use this; deletions still run a full prune. */
export async function syncConversationCatalogEntry (
  conversation: Conversation,
  client: ConversationCatalogSyncClient,
  fallbackTitle?: string
): Promise<void> {
  if (isCompanionThread(conversation.id)) return
  const payload = buildConversationCatalogSyncPayload(conversation, fallbackTitle)
  if (!payload.id || !payload.id.trim()) throw new Error('conversation id is required')
  await client.syncCatalogConversation(payload)
}

/** Mirror every Electron catalog conversation (real titles, timestamps,
 * searchable text and images) into Rust. Conversations missing from the list
 * are unlisted afterwards without deleting their transcripts. */
export async function syncConversationCatalogToRust (
  history: ConversationCatalogHistory,
  client: ConversationCatalogSyncClient,
  options?: {
    onError?: (id: string, error: unknown) => void
    shouldStop?: () => boolean
  }
): Promise<ConversationCatalogSyncResult> {
  const entries = await history.list()
  const keepIds: string[] = []
  let synced = 0
  let skipped = 0
  let failed = 0

  for (const entry of entries) {
    if (options?.shouldStop?.()) {
      return { total: entries.length, synced, skipped, failed, pruned: false }
    }
    const id = typeof entry?.id === 'string' ? entry.id.trim() : ''
    if (!id || isCompanionThread(id)) {
      skipped++
      continue
    }
    let conversation: Conversation | null = null
    try {
      conversation = await history.get(id)
    } catch (error) {
      failed++
      keepIds.push(id)
      options?.onError?.(id, error)
      continue
    }
    if (!conversation || conversation.id !== id) {
      skipped++
      continue
    }
    keepIds.push(id)
    try {
      const payload = buildConversationCatalogSyncPayload(
        conversation,
        typeof entry.title === 'string' ? entry.title : undefined,
        entry.updatedAt
      )
      await client.syncCatalogConversation({ ...payload, id })
      synced++
    } catch (error) {
      failed++
      options?.onError?.(id, error)
    }
  }

  let pruned = false
  if (!options?.shouldStop?.()) {
    try {
      await client.pruneConversationCatalog(keepIds)
      pruned = true
    } catch (error) {
      failed++
      options?.onError?.('__catalog_prune__', error)
    }
  }
  return { total: entries.length, synced, skipped, failed, pruned }
}
