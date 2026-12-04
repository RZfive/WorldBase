export type LocalAgentKind = 'codex' | 'claude' | 'opencode'

export function localWorkerKindFromId (id: string): LocalAgentKind | null {
  const kind = /^local_worker_(codex|claude|opencode)_[0-9a-f]{32}$/.exec(id)?.[1]
  return (kind as LocalAgentKind | undefined) ?? null
}

export interface LocalAgentProfile {
  agentId: string
  kind: LocalAgentKind
  name: string
  description: string
  executablePath: string
  version?: string
  available: boolean
  supportsResume: boolean
  supportsStructuredEvents: boolean
  supportsSessionDiscovery: boolean
}

export interface LocalAgentSessionSummary {
  agentId: string
  sessionId: string
  title: string
  cwd?: string
  updatedAt?: string
  status?: string
}

export interface LocalAgentSession {
  agentId: string
  sessionId: string
  updatedAt: string
}

export interface RoomLocalWorkspace {
  path: string
  source: 'group' | 'task' | 'project' | 'room'
}

export interface LocalCliRunOptions {
  modelId?: string
  reasoningEffort?: string
}

export interface LocalCliModelCatalog {
  defaultModelId: string | null
  models: Array<{ id: string; label: string }>
}

export const LOCAL_CLI_REASONING_EFFORTS = {
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max']
} as const

export interface RoomLocalWorkerOptions extends LocalCliRunOptions {
  role: string
  instructions?: string
  exitAfterTask: boolean
}

export interface RoomLocalWorker extends RoomLocalWorkerOptions {
  id: string
  kind: LocalAgentKind
}

export function roomLocalWorkerName (worker: Pick<RoomLocalWorker, 'id' | 'role'>): string {
  return `${worker.role}-${worker.id.split('_').at(-1)?.slice(0, 8)}`
}
