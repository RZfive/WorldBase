import fs from 'node:fs'
import type { AILogConversation } from './ai-log-store.js'
import type { Conversation } from './chat-history.js'

// A diagnostic log may contain whole provider requests and embedded images.
// Never let an oversized or incomplete log prevent opening the conversation.
const MAX_LOG_BYTES = 64 * 1024 * 1024

function turnKey (question: unknown, answer: unknown): string | undefined {
  if (typeof question !== 'string' || !question || typeof answer !== 'string' || !answer) return
  return JSON.stringify([question, answer])
}

/** Called only for an opened desktop chat, inside the history worker. No log
 * payload crosses IPC, and opening an old chat never rewrites its history. */
export function restoreLoggedTurnDurations (chat: Conversation, file: string): void {
  if (!chat.messages.some(m => m.role === 'assistant' && m.turnDurationMs == null)) return
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > MAX_LOG_BYTES) return
    const log: AILogConversation = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (log.id !== chat.id || !Array.isArray(log.sessions)) return

    // Retries, edits and steering can change the number and order of turns.
    // Require one exact prompt/answer pair on each side. Never guess by index.
    const durations = new Map<string, number | null>()
    for (const session of log.sessions) {
      const question = session?.uploadedMessages?.at(-1)
      if (session?.status !== 'completed' || !session.finishedAt || question?.role !== 'user') continue
      const key = turnKey(question.content, session.finalAssistantMessage?.content)
      if (!key) continue
      const elapsed = Date.parse(session.finishedAt) - Date.parse(session.startedAt)
      durations.set(key, durations.has(key) || !Number.isSafeInteger(elapsed) || elapsed < 0 ? null : elapsed)
    }

    const matches = new Map<string, number | null>()
    chat.messages.forEach((reply, index) => {
      const question = chat.messages[index - 1]
      if (reply.role !== 'assistant' || question?.role !== 'user') return
      const key = turnKey(question.content, reply.content)
      if (key && durations.get(key) != null) matches.set(key, matches.has(key) ? null : index)
    })
    for (const [key, index] of matches) {
      if (index != null) chat.messages[index].turnDurationMs ??= durations.get(key)!
    }
  } catch {
    // Logging is optional. The conversation remains valid without it.
  }
}
