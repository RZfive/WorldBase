import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Gemini CLI speaks the Gemini protocol. The model below selects its native
// tool dialect; the loopback relay supplies the actual benchmark model.
export function gemini ({ home, workspace, port, key, prompt }) {
  const modules = realpathSync(resolve(import.meta.dirname, '../../.tmp/agent-matrix/gemini/node_modules'))
  const entry = join(modules, '@google/gemini-cli/bundle/gemini.js')
  const dir = join(home, '.gemini')
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(join(dir, 'trustedFolders.json'), JSON.stringify({
    [realpathSync(workspace)]: 'TRUST_FOLDER'
  }), { mode: 0o600, flag: 'wx' })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({
    general: { enableAutoUpdate: false },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    security: { auth: { selectedType: 'gemini-api-key' } },
    tools: { core: ['list_directory', 'read_file', 'replace', 'write_file', 'glob', 'grep_search'] }
  }), { mode: 0o600, flag: 'wx' })
  return {
    command: process.execPath,
    args: [entry, '-m', 'gemini-2.5-flash', '--approval-mode', 'auto_edit', '--output-format', 'json', '-p', prompt],
    env: { HOME: home, GEMINI_CLI_HOME: home, GEMINI_API_KEY: key, GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:' + port },
    read: [modules]
  }
}
