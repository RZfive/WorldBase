import type { ChatMessage, Conversation, ConversationListEntry } from './chat-history.js'
import { isCompanionThread } from '../../shared/companion.js'

// Internal worker-to-main data. Local ids, provider selection and update
// guards never form part of the encrypted answer sent to the browser.
export type Text = { role: 'assistant' | 'user', text: string }
export type WebHistory = Pick<Conversation, 'id' | 'title' | 'updatedAt' | 'providerId' | 'selectedModel'
  | 'projectId' | 'targetProjectId' | 'workspaceRootPath' | 'workspaceRootName'> & {
  count: number
  lastId?: string
  outcome?: ChatMessage['webReplyStatus']
  messages: Text[]
}

// No generic history or model RPC. Only these two public text roles, without
// tool arguments, chain of thought, annotations, attachments or prompt context.
export function plain (content: ChatMessage['content']): string {
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : ''
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '')
}
export function visible (messages: ChatMessage[]): Text[] {
  const rows: Text[] = []
  for (const { role, content, blocks } of messages) {
    if (role !== 'user' && role !== 'assistant') continue
    // The desktop stores the *model* input in user.content, including
    // extracted file text, document selections and references. Its content
    // blocks are the actual bubbles. Never fall back for attachment-only turns.
    const displayed = role === 'user' && Array.isArray(blocks) && blocks.length > 0
    const text = displayed ? blocks.flatMap(block =>
      block?.kind === 'content' ? [plain(block.content)] : []).filter(Boolean).join('\n') : plain(content)
    if (role === 'user' && !displayed && /【(?:用户附件：|插件任务：|引用的对话片段】|网页(?:元素)?引用：|附件结束】)/u.test(text)) continue
    if (text.trim()) rows.push({ role, text })
  }
  return rows
}

// Local companion conversations can originate handoffs. Their contents and
// titles are excluded from all external and cross-conversation targets.
export function localDirectChat (row: ConversationListEntry): boolean {
  return !!row.id && row.id !== 'catalog' && /^[a-z0-9_-]{1,256}$/i.test(row.id) &&
    typeof row.title === 'string' && !!row.title.trim() && !row.groupId && !row.channelBindingId &&
    !/^(?:side-chat|sidechat|quick-|lightapp_)/i.test(row.id)
}

export function eligible (row: ConversationListEntry): boolean {
  return localDirectChat(row) && !isCompanionThread(row.id)
}

export function projectHistory (row: Conversation): WebHistory {
  const last = row.messages.at(-1)
  return {
    id: row.id, title: row.title, updatedAt: row.updatedAt,
    providerId: row.providerId, selectedModel: row.selectedModel,
    projectId: row.projectId, targetProjectId: row.targetProjectId,
    workspaceRootPath: row.workspaceRootPath, workspaceRootName: row.workspaceRootName,
    count: row.messages.length, lastId: last?.id,
    outcome: last?.webReplyStatus === 'failed' || last?.webReplyStatus === 'stopped' ? last.webReplyStatus : undefined,
    messages: visible(row.messages)
  }
}
