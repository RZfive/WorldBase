export type BotAcceptanceCheckKind = 'file_exists' | 'file_contains' | 'json_equals' | 'command' | 'http'

export interface BotAcceptanceCheckBase {
  id: string
  kind: BotAcceptanceCheckKind
  description?: string
}

export interface BotFileExistsCheck extends BotAcceptanceCheckBase {
  kind: 'file_exists'
  path: string
}

export interface BotFileContainsCheck extends BotAcceptanceCheckBase {
  kind: 'file_contains'
  path: string
  pattern: string
  flags?: string
}

export interface BotJsonEqualsCheck extends BotAcceptanceCheckBase {
  kind: 'json_equals'
  path: string
  jsonPath?: string
  value: unknown
}

export interface BotCommandCheck extends BotAcceptanceCheckBase {
  kind: 'command'
  command: string
  cwd?: string
  expectExitCode?: number
  stdoutContains?: string
  timeoutSeconds?: number
}

export interface BotHttpCheck extends BotAcceptanceCheckBase {
  kind: 'http'
  url: string
  method?: 'GET' | 'HEAD'
  expectStatus?: number
  bodyContains?: string
  timeoutSeconds?: number
}

export type BotAcceptanceCheck =
  | BotFileExistsCheck
  | BotFileContainsCheck
  | BotJsonEqualsCheck
  | BotCommandCheck
  | BotHttpCheck

export interface BotAcceptanceCheckResult {
  checkId: string
  kind: BotAcceptanceCheckKind
  description?: string
  passed: boolean
  detail: string
  durationMs: number
}

export interface BotAcceptanceRunResult {
  passed: boolean
  total: number
  passedCount: number
  failedCount: number
  results: BotAcceptanceCheckResult[]
  checkedAt: string
}
