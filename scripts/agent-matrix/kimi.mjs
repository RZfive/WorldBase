import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// @moonshot-ai/kimi-code 2.11.0. Keep the stock agent and system prompt.
// The local relay supplies an ephemeral key, not the provider credential.
export function kimi ({ home, model, baseURL, key, prompt }) {
  const modules = realpathSync(resolve(import.meta.dirname, '../../.tmp/agent-matrix/kimi/node_modules'))
  const entry = join(modules, '@moonshot-ai/kimi-code/dist/main.mjs')
  const config = join(home, '.kimi-code')
  const skills = join(home, 'empty-skills')
  mkdirSync(config, { mode: 0o700 })
  mkdirSync(skills, { mode: 0o700 })
  writeFileSync(join(config, 'config.toml'), [
    'default_model = "benchmark"',
    'telemetry = false',
    '[providers.benchmark]',
    'type = "openai"',
    'base_url = ' + JSON.stringify(baseURL),
    'api_key_env = "BENCH_API_KEY"',
    '[models.benchmark]',
    'provider = "benchmark"',
    'model = ' + JSON.stringify(model),
    'max_context_size = 128000',
    'capabilities = ["tool_use"]',
    '[tools]',
    'enabled = ["Read", "Write", "Edit", "Glob", "Grep"]',
    '[watch]',
    'enabled = false'
  ].join('\n'), { mode: 0o600, flag: 'wx' })
  return {
    command: process.env.KIMI_NODE || process.execPath,
    args: [entry, '--skills-dir', skills, '--output-format', 'stream-json', '-p', prompt],
    env: { HOME: home, KIMI_CODE_HOME: config, KIMI_CODE_NO_AUTO_UPDATE: '1', BENCH_API_KEY: key },
    read: [modules]
  }
}
