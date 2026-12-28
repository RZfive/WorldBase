import path from 'node:path'
import type { LocalAgentKind } from '../../shared/local-agent-types.js'

/** Separate invocation from interactive rooms. All materials travel over
 * stdin, never argv. The CLI is a text worker in an empty private cwd.
 * Never retry unsupported flags with the less restricted room command. */
export function leafCommand (kind: LocalAgentKind, prompt: string, sessionId?: string, modelId?: string) {
  if (sessionId && !/^[a-zA-Z0-9][\w.-]{0,191}$/.test(sessionId)) throw new Error('Invalid session binding.')
  const model = modelId ? ['--model=' + modelId] : []
  if (kind === 'codex') {
    return {
      args: [
        '-a', 'never', 'exec', ...(sessionId ? ['resume'] : []), '--json', '--skip-git-repo-check',
        '--ignore-user-config', '--ignore-rules', '--strict-config', '--disable', 'shell_tool',
        '--disable', 'unified_exec', '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
        ...['view_image', 'image_generation', 'hooks', 'apps', 'goals', 'browser_use_external', 'skill_mcp_dependency_install']
          .flatMap(feature => ['--disable', feature]),
        '--enable', 'skip_host_skill_discovery', '-c', 'approval_policy="never"',
        '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
        '-c', 'default_permissions="wb_leaf"',
        '-c', 'permissions.wb_leaf.filesystem={":minimal"="read",":workspace_roots"="read"}',
        '-c', 'permissions.wb_leaf.network.enabled=false',
        ...model, ...(sessionId ? ['--', sessionId] : []), '-'
      ],
      stdin: prompt
    }
  }
  if (kind === 'claude') {
    return {
      args: [
        '-p', '--output-format', 'stream-json', '--verbose', '--safe-mode', '--permission-prompts', 'none',
        '--permission-mode', 'dontAsk', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
        ...model, ...(sessionId ? ['--resume', sessionId] : [])
      ],
      stdin: prompt
    }
  }
  return {
    args: [
      'run', '--pure', '--format', 'json', '--dir', '.', '--agent', 'worldbase-leaf',
      ...model, ...(sessionId ? ['--session', sessionId] : [])
    ],
    stdin: prompt
  }
}

export function leafEnvironment (kind: LocalAgentKind, workingDirectory: string): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {}
  // Do not forward host IPC settings, unrelated credentials, user-supplied
  // startup scripts, or runtime config overrides into a leaf.
  const allow = [
    'HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP',
    'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'PATHEXT',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
    ...kind === 'claude' ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']
      : kind === 'codex' ? ['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']
        : ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'XDG_DATA_HOME', 'XDG_STATE_HOME']
  ]
  for (const key of allow) if (process.env[key]) base[key] = process.env[key]
  if (kind === 'opencode') {
    const permission = { '*': 'deny' }
    Object.assign(base, {
      // The private session has no user plugins, project tools or MCP config.
      // Provider credentials and conversation storage stay with the CLI.
      XDG_CONFIG_HOME: path.join(workingDirectory, '.config'),
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
      OPENCODE_PERMISSION: JSON.stringify(permission),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        permission, share: 'disabled', snapshot: false,
        // OpenCode injects a forced summary on the last allowed step. Leave
        // its first text response free of that instruction. Tools stay denied.
        agent: { 'worldbase-leaf': { mode: 'primary', permission, steps: 2 } }
      })
    })
  }
  return base
}

/** A CLI can report tool use in a mixed text event, outside the activity
 * shapes used by normal room conversations. Reject that response entirely. */
export function invalidLeafEvent (kind: LocalAgentKind, line: string): boolean {
  if (!line.trim()) return false
  try {
    const event = JSON.parse(line)
    if (typeof event?.type !== 'string') return true
    if (kind === 'codex') {
      if (!event.type.startsWith('item.')) return false
      const type = event.item?.type ?? event.item?.item_type
      return !['agent_message', 'reasoning', 'error'].includes(type)
    }
    if (kind === 'claude') {
      const content = event.message?.content
      return (Array.isArray(content) && content.some(block =>
        !['text', 'thinking', 'redacted_thinking'].includes(block?.type))) ||
        !!event.event?.content_block?.type?.includes('tool') ||
        event.type === 'system' && event.subtype === 'init' && !!event.tools?.length
    }
    return event.type.includes('tool') || event.part?.type === 'tool' || event.part?.tool != null
  } catch {
    return true
  }
}
