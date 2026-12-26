import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { data } from './tasks.mjs'
import { zcode } from './zcode.mjs'
import { qwen } from './qwen.mjs'
import { kimi } from './kimi.mjs'
import { gemini } from './gemini.mjs'

const tools = 'read_workspace_file,write_workspace_file,edit_workspace_file,patch_workspace_file,list_workspace_files,glob_workspace,grep_workspace'
export const agents = ['baseline', 'worldbase', 'opencode', 'zcode', 'pi', 'codex', 'kilo', 'qwen', 'kimi', 'gemini']

function binary (name) {
  const path = process.env.PATH.split(':').map(dir => join(dir, name)).find(existsSync)
  if (!path) throw new Error('Missing CLI ' + name)
  return realpathSync(path)
}

function client (agent, options) {
  const { home, workspace, model, baseURL, key, prompt } = options
  if (agent === 'zcode') return zcode(options)
  if (agent === 'qwen') return qwen(options)
  if (agent === 'kimi') return kimi(options)
  if (agent === 'gemini') return gemini(options)
  if (agent === 'baseline' || agent === 'worldbase') {
    const command = agent === 'baseline'
      ? (process.env.WORLDBASE_BASELINE_BIN || join(data, 'worldbase-base'))
      : (process.env.WORLDBASE_BENCH_BIN || resolve(data, '../../harness-rs/target/debug/worldbase'))
    const allowed = options.nativeTool ? 'read_workspace_file,' + options.nativeTool : tools
    return { command, args: ['coding', '--json', '--workspace', workspace, '--model', model, '--base-url', baseURL,
      '--data-dir', join(home, 'store'), '--allowed-tools', allowed, '--prompt', prompt], env: { WORLDBASE_E2E_API_KEY: key } }
  }
  if (agent === 'codex') {
    writeFileSync(join(home, 'config.toml'), [
      'model_provider = "benchmark"', 'web_search = "disabled"', '[model_providers.benchmark]',
      'name = "OpenCode Go"', 'base_url = "' + baseURL + '"', 'env_key = "BENCH_API_KEY"', 'wire_api = "responses"'
    ].join('\n'))
    // macOS rejects nested Seatbelt profiles. Only launch() can start this
    // private client and always wraps it in the same restrictive outer profile.
    return { command: binary('codex'), args: ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'danger-full-access',
      '--json', '-m', model, prompt + ' For local file operations, exec_command with cat and apply_patch is permitted.'], env: { CODEX_HOME: home, BENCH_API_KEY: key } }
  }
  if (agent === 'opencode' || agent === 'kilo') {
    const config = { enabled_providers: ['benchmark'], small_model: 'benchmark/' + model,
      permission: { '*': 'deny', read: 'allow', edit: 'allow', grep: 'allow', glob: 'allow', list: 'allow' },
      provider: { benchmark: { npm: '@ai-sdk/openai-compatible', name: 'OpenCode Go', options: { baseURL, apiKey: key },
        models: { [model]: { name: model, limit: { context: 128000, output: 8192 } } } } } }
    if (agent === 'kilo') {
      const bin = join(data, 'kilo/node_modules/@kilocode/cli-darwin-' + process.arch + '/bin')
      const settings = join(home, '.config/kilo')
      mkdirSync(settings, { recursive: true })
      writeFileSync(join(settings, 'kilo.json'), JSON.stringify(config))
      return { command: join(bin, 'kilo'), read: [bin],
        args: ['run', '--format', 'json', '-m', 'benchmark/' + model, prompt],
        env: { KILO_DISABLE_AUTOUPDATE: '1', KILO_DISABLE_MODELS_FETCH: '1' } }
    }
    return { command: binary('opencode'), args: ['run', '--pure', '--format', 'json', '-m', 'benchmark/' + model, prompt],
      env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' } }
  }
  if (agent === 'pi') {
    const config = { providers: { benchmark: { baseUrl: baseURL, api: 'openai-completions', apiKey: key,
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
      models: [{ id: model, contextWindow: 128000, maxTokens: 8192 }] } } }
    writeFileSync(join(home, 'models.json'), JSON.stringify(config))
    return { command: join(data, 'pi/node_modules/.bin/pi'), args: ['--no-session', '--no-extensions', '--no-skills',
      '--tools', 'read,edit,write,find,grep,ls', '--provider', 'benchmark', '--model', model, '--mode', 'json', '-p', prompt],
      env: { PI_CODING_AGENT_DIR: home, PI_SKIP_VERSION_CHECK: '1' } }
  }
  throw new Error('Unknown agent')
}

// Permission prompts alone are not a sandbox. Even a CLI with just "read" and
// "edit" can access unrelated files. Do not fall back to an unsandboxed run.
export function launch (agent, options) {
  const { home, workspace, port } = options
  const { command, args, env, read: runtime = [] } = client(agent, options)
  const executable = command.includes('/') ? realpathSync(command) : binary(command)
  const read = [realpathSync(process.execPath), executable, ...runtime.map(path => realpathSync(path))]
  if (agent === 'pi') read.push(join(data, 'pi/node_modules'))
  if (agent === 'codex' && executable.endsWith('/@openai/codex/bin/codex.js')) {
    read.push(resolve(dirname(executable), '..'))
  }
  if (agent === 'opencode') read.push(join(dirname(executable), 'opencode.bin'))
  if (agent === 'zcode' && args[0].endsWith('.cjs')) {
    const entry = realpathSync(args[0])
    read.push(entry.endsWith('/ZCode.app/Contents/Resources/glm/zcode.cjs') ? dirname(entry) : entry)
  }
  const tmp = join(home, 'tmp')
  mkdirSync(tmp)
  const profile = `(version 1)
    (deny default)
    (allow process-fork process-exec system-info sysctl-read mach-lookup ipc-posix* file-read-metadata file-test-existence file-map-executable)
    (allow file-read* (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System")
      (subpath "/Library/Apple") (subpath "/private/etc") (subpath "/private/var/db/timezone") (subpath "/dev") (subpath "/opt/homebrew/Cellar")
      ${read.map(path => '(subpath ' + JSON.stringify(path) + ')').join(' ')})
    (allow file-read* file-write* (subpath ${JSON.stringify(home)}) (subpath ${JSON.stringify(workspace)}) (literal "/dev/null"))
    (allow network-outbound (remote ip "localhost:${port}"))`
  return { command: '/usr/bin/sandbox-exec', args: ['-p', profile, executable, ...args],
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: home, TMPDIR: tmp, ...env }, cwd: workspace }
}
