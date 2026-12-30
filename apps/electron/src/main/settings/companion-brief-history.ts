import { isCompanionThread } from '../../shared/companion.js'
import { briefExcerpt, type BriefContext, type BriefContextRequest, type BriefConversation } from '../../shared/companion-brief.js'
import type { ChatMessage, Conversation, ConversationListEntry, ToolRun } from './chat-history.js'
import { eligible, localDirectChat, plain, visible } from './web-chat-history.js'

export type BriefHistoryRequest = Pick<BriefContextRequest, 'companionId' | 'handoffs'>
export type BriefHistory = Pick<BriefContext, 'conversations' | 'handoffs' | 'incomplete'>

function unfinished (tool: ToolRun) {
  return tool.status === 'running' || tool.progress?.some(step => step.stage === 'Stopped' || step.stage === '已停止')
}

function reply (message: ChatMessage, limit: number) {
  if (message.role !== 'assistant' || message.webReplyStatus || message.roomReplyStatus ||
      message.toolRuns?.some(unfinished) || message.blocks?.some(block =>
        block.kind === 'error' || (block.kind === 'tool' && unfinished(block.toolRun)) ||
        ((block.kind === 'auth_request' || block.kind === 'sudo_password_request') && block.status === 'pending'))) return ''
  // The done event replaces content with the actual final output. Blocks
  // can include earlier progress text interspersed with calls and reasoning.
  const text = plain(message.content).trim()
  return /^\((?:Stopped|已停止|No response|无响应)\)$/.test(text) ? '' : briefExcerpt(text, limit)
}

function recentTurns (chat: Conversation, limit: number): BriefConversation['turns'] {
  const turns: BriefConversation['turns'] = []
  for (let i = chat.messages.length - 1; i > 0 && turns.length < limit; i--) {
    const question = chat.messages[i - 1]
    const answer = chat.messages[i]
    if (question?.role !== 'user' || question.handoff || question.webReplyStatus || answer?.role !== 'assistant') continue
    // User.content can contain files and quotations supplied to the model.
    // Only use the text shown in the user's own bubble.
    const text = visible([question])[0]?.text
    if (!text || /【(?:文档(?:选区|全文|节选)：|用户附件：|(?:文档|选区|附件)结束】)/u.test(text)) continue
    const assistant = reply(answer, 600)
    if (assistant) turns.push({ user: briefExcerpt(text, 180), assistant })
  }
  return turns.reverse()
}

function receipt (chat: Conversation, taskId: string, owner: string): string {
  const index = chat.messages.findIndex(message => message?.role === 'user' && message.id === taskId)
  const record = chat.messages[index]?.handoff
  if (!record || record.sourceId !== owner || record.conversationId !== chat.id || !record.answerId ||
      (record.outcome !== 'completed' && record.outcome !== 'partial')) return ''
  // An edited or forked history may no longer have the original answer.
  // Never substitute another response, including a later answer in this chat.
  for (let i = index + 1; i < chat.messages.length; i++) {
    const message = chat.messages[i]
    if (message.role === 'user') break
    if (message.id === record.answerId) return reply(message, 700)
  }
  return ''
}

export function projectBriefHistory (
  request: BriefHistoryRequest, busyIds: string[], catalog: ConversationListEntry[], read: (id: string) => Conversation | null
): BriefHistory {
  const result: BriefHistory = { conversations: [], handoffs: [], incomplete: false }
  const owner = request.companionId
  if (!isCompanionThread(owner) || !catalog.some(row => row.id === owner && localDirectChat(row))) {
    return { ...result, incomplete: true }
  }
  const busy = new Set(busyIds)
  const cutoff = Date.now() - 7 * 86400000
  const ordinary = catalog.filter(row => eligible(row) && !busy.has(row.id))
  const allowed = new Set(ordinary.map(row => row.id))
  const requests = request.handoffs.slice(0, 6).filter(item => item?.taskId && allowed.has(item.conversationId))
  // Bound reads even when every recent conversation is an empty draft.
  const recent = ordinary.filter(row => Date.parse(row.updatedAt) >= cutoff)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 10)
  const targets = new Set(requests.map(item => item.conversationId))
  const ids = new Set([owner, ...recent.map(row => row.id), ...targets])
  const answers = new Map<string, string>()
  let remaining = 5
  for (const id of ids) {
    const own = id === owner
    if (!own && !remaining && !targets.has(id)) continue
    try {
      const chat = read(id)
      if (!chat || chat.id !== id || !localDirectChat(chat) || !Array.isArray(chat.messages)) {
        if (own) return { ...result, incomplete: true }
        result.incomplete = true
        continue
      }
      if (busy.has(id)) continue
      for (const task of requests) {
        if (task.conversationId !== id) continue
        const answer = receipt(chat, task.taskId, owner)
        if (answer) answers.set(task.taskId, answer)
      }
      const updated = Date.parse(chat.updatedAt)
      if (!Number.isFinite(updated) || updated < cutoff || (!own && !remaining)) continue
      const turns = recentTurns(chat, own ? 3 : 2)
      if (!turns.length) continue
      result.conversations.push({ id, title: briefExcerpt(chat.title, 100), updatedAt: new Date(updated).toISOString(), turns })
      if (!own) remaining--
    } catch {
      result.incomplete = true
      if (own) return result
    }
  }
  for (const { taskId } of requests) {
    const answer = answers.get(taskId)
    if (answer) result.handoffs.push({ taskId, result: answer })
    answers.delete(taskId)
  }
  return result
}
