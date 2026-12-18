export interface BotAskUserQuestion {
  id: string
  question: string
  options: string[]
}

export interface BotAskUserPendingRequest {
  requestId: string
  goalId: string
  goalTitle: string
  questions: BotAskUserQuestion[]
  createdAt: string
}

export interface BotAskUserAnswer {
  questionId: string
  selectedOption?: string | null
  customAnswer?: string | null
}

export interface BotAskUserAnswerResult {
  ok: boolean
  error?: string
}
