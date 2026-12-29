import type {
  BotAskUserAnswer,
  BotAskUserPendingRequest,
  BotAskUserQuestion
} from '../../shared/bot-ask-user-types.js'
import { BOT_DECISION_TIMEOUT_MS } from '../../shared/bot-workspace.js'

export const BOT_ASK_USER_TIMEOUT_MS = BOT_DECISION_TIMEOUT_MS

export interface BotAskUserBrokerHandlers {
  resolveGoalTitle?: (goalId: string) => string | undefined
  onRequest?: (request: BotAskUserPendingRequest) => void
  onCancelled?: (payload: { requestId: string }) => void
  onChanged?: (pending: BotAskUserPendingRequest[]) => void
}

export interface BotAskUserAskInput {
  requestId: string
  goalId: string
  questions: BotAskUserQuestion[]
  signal?: AbortSignal
  timeoutMs?: number
}

interface PendingEntry {
  request: BotAskUserPendingRequest
  resolve: (answers: BotAskUserAnswer[] | null) => void
  timer: ReturnType<typeof setTimeout> | null
  onAbort: (() => void) | null
  signal?: AbortSignal
}

function cloneQuestions (questions: BotAskUserQuestion[]): BotAskUserQuestion[] {
  return questions.map(question => ({
    id: question.id,
    question: question.question,
    options: [...question.options]
  }))
}

function cloneRequest (request: BotAskUserPendingRequest): BotAskUserPendingRequest {
  return {
    ...request,
    questions: cloneQuestions(request.questions)
  }
}

/** Validate answers against the pending questions and return a normalized list.
 * Every question must be answered by a valid option or a non-empty custom text. */
export function normalizeBotAskUserAnswers (
  questions: BotAskUserQuestion[],
  rawAnswers: unknown
): { ok: true; answers: BotAskUserAnswer[] } | { ok: false; error: string } {
  if (!Array.isArray(rawAnswers)) return { ok: false, error: 'answers must be an array' }
  const byQuestion = new Map<string, Record<string, unknown>>()
  for (const item of rawAnswers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const questionId = typeof record.questionId === 'string' ? record.questionId.trim() : ''
    if (!questionId || byQuestion.has(questionId)) continue
    byQuestion.set(questionId, record)
  }
  const answers: BotAskUserAnswer[] = []
  for (const question of questions) {
    const record = byQuestion.get(question.id)
    if (!record) return { ok: false, error: 'Please answer every question.' }
    const selected = typeof record.selectedOption === 'string' ? record.selectedOption.trim() : ''
    const custom = typeof record.customAnswer === 'string' ? record.customAnswer.trim() : ''
    if (custom) {
      answers.push({ questionId: question.id, selectedOption: null, customAnswer: custom.slice(0, 4000) })
      continue
    }
    if (selected && question.options.includes(selected)) {
      answers.push({ questionId: question.id, selectedOption: selected, customAnswer: null })
      continue
    }
    return { ok: false, error: 'Please answer every question.' }
  }
  return { ok: true, answers }
}

/** In-memory bridge between a Bot's Rust `ask_user` call and the renderer
 * dialog. The waiting run stays paused until the user answers, the run is
 * aborted, or the bounded timeout elapses. */
export class BotAskUserBroker {
  private readonly pending = new Map<string, PendingEntry>()
  private handlers: BotAskUserBrokerHandlers = {}

  setHandlers (handlers: BotAskUserBrokerHandlers): void {
    this.handlers = { ...this.handlers, ...handlers }
  }

  list (): BotAskUserPendingRequest[] {
    return [...this.pending.values()].map(entry => cloneRequest(entry.request))
  }

  get (requestId: string): BotAskUserPendingRequest | null {
    const entry = this.pending.get(requestId)
    return entry ? cloneRequest(entry.request) : null
  }

  ask (input: BotAskUserAskInput): Promise<BotAskUserAnswer[] | null> {
    const questions = cloneQuestions(input.questions || [])
    if (!input.requestId.trim() || !input.goalId.trim() || questions.length === 0) {
      return Promise.resolve(null)
    }
    return new Promise<BotAskUserAnswer[] | null>((resolve) => {
      const existing = this.pending.get(input.requestId)
      if (existing) this.finish(input.requestId, null, true)
      const goalTitle = this.handlers.resolveGoalTitle?.(input.goalId)?.trim() || input.goalId
      const request: BotAskUserPendingRequest = {
        requestId: input.requestId,
        goalId: input.goalId,
        goalTitle,
        questions,
        createdAt: new Date().toISOString()
      }
      const entry: PendingEntry = {
        request,
        resolve,
        timer: null,
        onAbort: null,
        signal: input.signal
      }
      this.pending.set(input.requestId, entry)
      try {
        this.handlers.onRequest?.(cloneRequest(request))
      } catch (error) {
        console.error('[bot-ask-user] onRequest handler failed:', (error as Error).message)
      }
      this.notifyChanged()
      const timeoutMs = typeof input.timeoutMs === 'number' && input.timeoutMs > 0
        ? input.timeoutMs
        : BOT_ASK_USER_TIMEOUT_MS
      entry.timer = setTimeout(() => this.finish(input.requestId, null, true), timeoutMs)
      entry.timer.unref?.()
      if (input.signal) {
        const onAbort = () => this.finish(input.requestId, null, true)
        entry.onAbort = onAbort
        if (input.signal.aborted) {
          queueMicrotask(onAbort)
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true })
        }
      }
    })
  }

  answer (requestId: string, rawAnswers: unknown): { ok: boolean; error?: string } {
    const entry = this.pending.get(requestId)
    if (!entry) return { ok: false, error: 'This question is no longer pending.' }
    const normalized = normalizeBotAskUserAnswers(entry.request.questions, rawAnswers)
    if (!normalized.ok) return normalized
    this.finish(requestId, normalized.answers, false)
    return { ok: true }
  }

  cancel (requestId: string): boolean {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    this.finish(requestId, null, true)
    return true
  }

  cancelAll (): void {
    for (const requestId of [...this.pending.keys()]) this.finish(requestId, null, true)
  }

  private finish (requestId: string, answers: BotAskUserAnswer[] | null, cancelled: boolean): void {
    const entry = this.pending.get(requestId)
    if (!entry) return
    this.pending.delete(requestId)
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.onAbort && entry.signal) entry.signal.removeEventListener('abort', entry.onAbort)
    if (cancelled) {
      try {
        this.handlers.onCancelled?.({ requestId })
      } catch (error) {
        console.error('[bot-ask-user] onCancelled handler failed:', (error as Error).message)
      }
    }
    this.notifyChanged()
    entry.resolve(answers)
  }

  private notifyChanged (): void {
    try {
      this.handlers.onChanged?.(this.list())
    } catch (error) {
      console.error('[bot-ask-user] onChanged handler failed:', (error as Error).message)
    }
  }
}

/** Process-wide broker used by the Bot host request handler and IPC. */
export const botAskUserBroker = new BotAskUserBroker()
