import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const bundle = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'
const disabledTools = [
  'Bash Agent Task TaskOutput TaskStop WebSearch WebFetch',
  'AskUserQuestion EnterPlanMode ExitPlanMode TodoRead TodoWrite',
  'ListSessions ReadSession CreateSession ForkSession SendToSession',
  'WaitSessions InterruptSession RenameSession ListModels',
].join(' ')

// ZCode CLI 0.18 selects its model via the personal provider file, not --model.
// Give it a fresh home and only the per-run credential for the loopback proxy.
export function zcode({ home, workspace, model, baseURL, key, prompt }) {
  const cli = process.env.ZCODE_BIN || (existsSync(bundle) ? bundle : 'zcode')
  const provider = join(home, '.zcode', 'v2', 'provider_config.json')
  const runtime = join(home, '.zcode', 'cli', 'config.json')
  const providerId = 'bench'
  mkdirSync(join(home, '.zcode', 'v2'), { recursive: true, mode: 0o700 })
  mkdirSync(join(home, '.zcode', 'cli'), { recursive: true, mode: 0o700 })
  writeFileSync(provider, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId, providerName: 'Benchmark',
          config: {
            group: 'standard-personal',
            access: { type: 'api-key', apiKey: key },
            api: { type: 'openai-chat-completions', baseUrl: baseURL },
            personalModelIds: [model],
          },
        }],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId, modelId: model },
    },
  }), { mode: 0o600, flag: 'wx' })
  writeFileSync(runtime, JSON.stringify({
    features: { mcp: false, subagent: false, memory: false, skill: false },
    memory: { use: false },
    plugins: { enabled: false },
    skills: { enabled: false },
    hooks: { enabled: false },
  }), { mode: 0o600, flag: 'wx' })
  const node = cli.endsWith('.cjs')
  const bundledConfig = join(dirname(cli), '..', 'config', 'provider', 'zcode-builtin.json')
  const env = {
    PATH: process.env.PATH,
    HOME: home, USERPROFILE: home, ZCODE_DATA_BASE_DIR: home,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: provider,
  }
  if (node && existsSync(bundledConfig)) {
    // Desktop packages keep this file outside the CLI's default search path.
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = join(home, '.zcode', 'v2', 'zcode-builtin.json')
    copyFileSync(bundledConfig, env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE)
  }
  return {
    command: node ? process.execPath : cli,
    args: [
      ...(node ? [cli] : []),
      '--cwd', workspace, '--mode', 'edit', '--no-color', '--json',
      '--disallowed-tools', disabledTools,
      '--prompt', prompt,
    ],
    env,
  }
}
