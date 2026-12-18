export type BotHandoffKind = 'request' | 'response'

export type BotHandoffStatus = 'queued' | 'delivered' | 'completed' | 'failed' | 'cancelled'

export type BotHandoffTarget =
  | { kind: 'local-bot'; goalId: string }
  | { kind: 'external'; transport: string; address: string }

export interface BotHandoffRecord {
  id: string
  kind: BotHandoffKind
  fromGoalId: string
  toGoalId: string | null
  target: BotHandoffTarget
  task: string
  context?: string
  status: BotHandoffStatus
  hop: number
  parentHandoffId?: string | null
  claimedByRunKey?: string | null
  resultSummary?: string
  error?: string
  createdAt: string
  updatedAt: string
  deliveredAt?: string | null
  completedAt?: string | null
}

export interface BotHandoffSnapshot {
  handoffs: BotHandoffRecord[]
}

export interface BotHandoffDelivery {
  record: BotHandoffRecord
}

export interface BotHandoffTransport {
  readonly name: string
  deliver (delivery: BotHandoffDelivery): Promise<{ accepted: boolean; remoteId?: string; error?: string }>
}

export interface BotHandoffSendInput {
  fromGoalId: string
  target: BotHandoffTarget
  task: string
  context?: string
  parentHandoffId?: string | null
}
