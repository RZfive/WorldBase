import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { data } from './tasks.mjs'

export function qwen ({ home, model, baseURL, key, prompt }) {
  const modules = join(data, 'qwen/node_modules')
  const config = join(home, '.qwen')
  mkdirSync(config, { mode: 0o700 })
  // Qwen 0.31.1 registers assistants and discovery tools outside tools.core.
  // Disable those too so only the six local file tools are advertised.
  writeFileSync(join(config, 'settings.json'), JSON.stringify({
    general: { enableAutoUpdate: false },
    memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false },
    tools: {
      core: ['read_file', 'write_file', 'edit', 'grep_search', 'glob', 'list_directory'],
      disabled: [
        'skill', 'tool_call', 'tool_search', 'agent', 'list_agents', 'send_message', 'task_stop',
        'enter_worktree', 'exit_worktree', 'get_goal', 'update_goal', 'prune_tool_result',
        'record_artifact', 'report_findings'
      ]
    },
    telemetry: { enabled: false },
    privacy: { usageStatisticsEnabled: false }
  }), { flag: 'wx', mode: 0o600 })
  return {
    command: join(modules, '.bin/qwen'),
    args: ['--auth-type', 'openai', '--model', model, '--approval-mode', 'auto-edit', '--output-format', 'json', '-p', prompt],
    env: { HOME: home, OPENAI_BASE_URL: baseURL, OPENAI_API_KEY: key },
    read: [modules]
  }
}
