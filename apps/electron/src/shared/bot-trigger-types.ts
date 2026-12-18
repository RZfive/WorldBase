export type BotTriggerKind = 'file_changed' | 'url_changed' | 'webhook'

export type BotUrlTriggerCondition = 'changed' | 'match' | 'not_match'

export interface BotTriggerBase {
  id: string
  goalId: string
  kind: BotTriggerKind
  title: string
  enabled: boolean
  cooldownMinutes: number
  createdAt: string
  updatedAt: string
}

export interface BotFileTrigger extends BotTriggerBase {
  kind: 'file_changed'
  path: string
  pattern?: string
}

export interface BotUrlTrigger extends BotTriggerBase {
  kind: 'url_changed'
  url: string
  intervalMinutes: number
  condition: BotUrlTriggerCondition
  pattern?: string
  selector?: string
}

export interface BotWebhookTrigger extends BotTriggerBase {
  kind: 'webhook'
  token: string
}

export type BotTrigger = BotFileTrigger | BotUrlTrigger | BotWebhookTrigger

export interface BotTriggerInput {
  id?: string
  goalId?: string
  kind: BotTriggerKind
  title?: string
  enabled?: boolean
  cooldownMinutes?: number
  path?: string
  pattern?: string
  url?: string
  intervalMinutes?: number
  condition?: BotUrlTriggerCondition
  selector?: string
  token?: string
}

export interface BotTriggerEvent {
  id: string
  goalId: string
  triggerId: string
  kind: BotTriggerKind
  title: string
  summary: string
  payload?: string
  occurredAt: string
}

export interface BotTriggerRuntimeInfo {
  triggerId: string
  lastCheckedAt?: string | null
  lastFiredAt?: string | null
  lastError?: string | null
  /** URL trigger state: content hash for `changed`, 'true'/'false' for `match`/`not_match`. */
  fingerprint?: string | null
}

export interface BotTriggerSnapshot {
  triggers: BotTrigger[]
  events: BotTriggerEvent[]
  runtime: Record<string, BotTriggerRuntimeInfo>
  webhookBaseUrl?: string | null
  webhookError?: string | null
}
