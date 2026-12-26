import { useI18n } from 'vue-i18n'
import { getToolRunDisplayName } from '../message-utils'

const localAgents: Record<string, string> = {
  local_cli_codex: 'Codex CLI',
  local_cli_claude: 'Claude Code',
  local_cli_opencode: 'OpenCode'
}

export function botAgentName (id: string): string {
  return Object.hasOwn(localAgents, id) ? localAgents[id] : id
}

/** Keep technical identifiers available in the trace and searchable alongside
 * translated action names. MCP and user-defined tools can have arbitrary names. */
export function useBotActionLabel () {
  const { t, te } = useI18n()
  return (name: string) => {
    const key = 'chatUi.botActions.' + name
    if (/^[a-z][a-z0-9_]*$/.test(name) && te(key)) return t(key)
    return getToolRunDisplayName(name, t)
  }
}
