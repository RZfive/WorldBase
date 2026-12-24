export function isLightAppId (value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,64}$/.test(value)
}

export interface LightAppAction {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  mutates?: boolean
}

export interface LightAppSummary {
  id: string
  name: string
  description?: string
  format?: 'html' | 'tsx' | 'headless'
  createdAt: string
  updatedAt?: string
  version?: string
  enabled?: boolean
  permissions?: string[]
  surfaces?: string[]
  actions?: LightAppAction[]
}

export type LightAppSource = Omit<LightAppSummary, 'id' | 'createdAt' | 'updatedAt' | 'actions' | 'enabled' | 'format' | 'version'> & {
  id?: string
  html?: string
  tsx?: string
  actions?: Array<LightAppAction & {
    code?: string
    wasm?: { base64: string; export: string; args: string[] }
  }>
}

export type LightAppDefinition = Omit<LightAppSummary, 'actions'> & LightAppSource
export interface LightAppAgentProgress { runId: string; text?: string; activity?: string }
export interface LightAppAgentRequest { id: string; runId: string; task: string; input?: unknown }

export interface LightAppAPI {
  list(): Promise<{ apps: LightAppSummary[] }>
  delete(id: string): Promise<unknown>
  get(id: string): Promise<{ app: LightAppDefinition }>
  save(app: LightAppSource): Promise<{ app: LightAppSummary }>
  state(id: string, version?: string): Promise<{ state: Record<string, unknown> }>
  patch(id: string, patch: Record<string, unknown>, version?: string): Promise<{ state: Record<string, unknown> }>
  invoke(id: string, name: string, input: unknown, version?: string): Promise<{ result: unknown }>
  agent(request: LightAppAgentRequest): Promise<{ text: string }>
  cancel(runId: string): Promise<unknown>
  onProgress(cb: (event: LightAppAgentProgress) => void): () => void
  fetch(id: string, url: string): Promise<string>
  generate(id: string, prompt: string): Promise<{ id: string; model: string }>
}
