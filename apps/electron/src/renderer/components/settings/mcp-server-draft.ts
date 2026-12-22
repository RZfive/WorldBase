export interface MCPServerDraft extends Omit<MCPServerConfig, 'args' | 'env' | 'headers'> {
  argsText: string
  envText: string
  headersText: string
}

function encodeMap (entries: Record<string, string>): string {
  return Object.entries(entries).map(([name, value]) => `${name}=${value}`).join('\n')
}

export function buildDraft (server?: MCPServerConfig | null): MCPServerDraft {
  if (!server) {
    return {
      id: `mcp_${Date.now().toString(36)}`, name: '', enabled: true, transport: 'stdio',
      command: '', argsText: '', cwd: '', envText: '', url: '', headersText: '', timeoutMs: 15000
    }
  }
  const { args, env, headers, ...config } = server
  return { ...config, argsText: args.join('\n'), envText: encodeMap(env), headersText: encodeMap(headers) }
}

// Split only at the first equals sign. Credentials can contain '=' and spaces.
function readMap (text: string, headers: boolean) {
  const seen = new Set<string>()
  const entries: [string, string][] = []
  const lines = text.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    const separator = line.indexOf('=')
    const key = line.slice(0, separator).trim()
    const canonical = headers ? key.toLowerCase() : key
    const invalid = headers ? !/^[!#$%&'*+.^_`|~a-z\d-]+$/i.test(key) : !key || key.includes('\0')
    if (separator < 1 || invalid || key === '__proto__' || seen.has(canonical)) {
      return { entries, errorLine: index + 1 }
    }
    seen.add(canonical)
    entries.push([key, line.slice(separator + 1)])
  }
  return { entries }
}

type DraftError = { field: keyof MCPServerDraft; key: string; line?: number }

export function validateDraft (draft: MCPServerDraft): DraftError | undefined {
  if (!draft.name.trim()) return { field: 'name', key: 'requiredName' }
  if (draft.transport === 'stdio') {
    if (!draft.command.trim()) return { field: 'command', key: 'requiredCommand' }
    const line = readMap(draft.envText, false).errorLine
    if (line) return { field: 'envText', key: 'invalidEnv', line }
  } else {
    const url = draft.url.trim()
    if (!url) return { field: 'url', key: 'requiredUrl' }
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url) || /\s/.test(url)) {
      return { field: 'url', key: 'invalidUrl' }
    }
    const line = readMap(draft.headersText, true).errorLine
    if (line) return { field: 'headersText', key: 'invalidHeaders', line }
  }
  if (!Number.isInteger(draft.timeoutMs) || draft.timeoutMs < 1000 || draft.timeoutMs > 300000) {
    return { field: 'timeoutMs', key: 'invalidTimeout' }
  }
}

// Keep the previous transport's saved values intact if the user switches
// transport midway through editing an incomplete set of variables or headers.
export function materializeDraft (draft: MCPServerDraft, previous?: MCPServerConfig): MCPServerConfig {
  const stdio = draft.transport === 'stdio'
  return {
    id: draft.id,
    name: draft.name.trim(),
    enabled: draft.enabled,
    transport: draft.transport,
    timeoutMs: draft.timeoutMs,
    command: stdio ? draft.command.trim() : previous?.command ?? '',
    args: stdio ? draft.argsText.split(/\r?\n/).map(arg => arg.trim()).filter(Boolean) : previous?.args ?? [],
    cwd: stdio ? draft.cwd.trim() : previous?.cwd ?? '',
    env: stdio ? Object.fromEntries(readMap(draft.envText, false).entries) : previous?.env ?? {},
    url: stdio ? previous?.url ?? '' : draft.url.trim(),
    headers: stdio ? previous?.headers ?? {} : Object.fromEntries(readMap(draft.headersText, true).entries)
  }
}
