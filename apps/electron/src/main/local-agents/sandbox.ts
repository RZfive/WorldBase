import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { LocalAgentKind } from '../../shared/local-agent-types.js'
import { minimalEnvironment, sandboxCommand } from '../system-capabilities/agent-sandbox.js'
import { leafEnvironment } from '../teams/leaf-command.js'

function privateDirectory (parent: string, name: string): string {
  const directory = path.join(parent, name)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(directory) !== directory) {
    throw new Error('Unsafe local CLI state directory.')
  }
  return directory
}

/** Keep each provider's session files outside the source tree. A worker
 * never shares its writable home with the user's login shell or a peer. */
export function cliStateDirectory (data: string, group: string, agent: string, cwd: string): string {
  const scope = createHash('sha256').update(JSON.stringify([group, agent, realpathSync(cwd)])).digest('hex')
  return privateDirectory(privateDirectory(realpathSync(data), 'cli-state'), scope)
}

export function cliProbeDirectory (data: string): string {
  return privateDirectory(realpathSync(data), 'cli-probe')
}

export function cliCommand (
  kind: LocalAgentKind, executable: string, args: string[], cwd: string, state: string,
  options: { writable?: boolean; leaf?: boolean; credentials?: boolean } = {}
) {
  const command = sandboxCommand(cwd, options.writable && !options.leaf ? 'agent' : 'agent-read-only', executable, args)
  const env: NodeJS.ProcessEnv = { ...minimalEnvironment(), WORLD_BASE_CLI_HOME: state, CI: '1' }
  if (options.credentials) {
    const keys = kind === 'claude' ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
      : kind === 'codex' ? ['CODEX_API_KEY', 'OPENAI_API_KEY'] : ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']
    for (const key of keys) if (process.env[key]) env[key] = process.env[key]
  }
  if (kind === 'codex') env.CODEX_HOME = privateDirectory(state, 'codex')
  if (kind === 'claude') env.CLAUDE_CONFIG_DIR = privateDirectory(state, 'claude')
  if (kind === 'opencode') {
    const source = options.leaf ? leafEnvironment(kind, state) : process.env
    for (const key of ['OPENCODE_PERMISSION', 'OPENCODE_CONFIG_CONTENT']) {
      if (options.credentials && source[key]) env[key] = source[key]
    }
    env.OPENCODE_DISABLE_AUTOUPDATE = '1'
    env.OPENCODE_DISABLE_PROJECT_CONFIG = '1'
    env.OPENCODE_DISABLE_DEFAULT_PLUGINS = '1'
    env.OPENCODE_DISABLE_EXTERNAL_SKILLS = '1'
    env.OPENCODE_DISABLE_CLAUDE_CODE = '1'
    env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = '1'
  }
  return { ...command, env }
}
