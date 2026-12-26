// Additional clients for the one-submission protocol. The original nine
// keep their archived launch code and scores. Only loopback credentials
// may be passed to the commands below.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { launch } from './agents.mjs'
import { data } from './tasks.mjs'

export const versions = {
  goose: '1.64.0', cline: '3.0.77', crush: '1.2.1', aider: '0.86.2'
}
export const clients = Object.keys(versions)
export const binaries = {
  goose: '335445e56fb3a4a50f8e6016d3523b180cae8ac2644b081059fec3704990d5f4',
  cline: '3f32a61ac3787ab4a9f5b3b0c303a1290098baaaa186f01b22d3b257b23df139',
  crush: '1c1cc4cbe20859b200e71d4cc82b2adecfdd028585f9cca78c1613acf9541946',
  'aider-runtime/.venv/bin/python': '3274dde21f9767655564d093e63c9a5faacefbf1d41bc1e6bf8b6f6e5a441903',
  'aider-runtime/.venv/lib/python3.12/site-packages/aider/main.py': 'a93787156610c3f03cdcc0c9c096a7140dfa208986bd739b64a745533bee9c71',
  'aider-runtime/.venv/lib/python3.12/site-packages/litellm/model_prices_and_context_window_backup.json':
    'e8da995ddcffc05a8dcbe4a8504326a6e352ba9e38151e147cbb5b4b694c937d'
}
export const runtime = resolve(process.env.WORLDBASE_ADDITIONAL_DIR || join(data, 'phase2/additional'))
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function validateInstall () {
  for (const [relative, expected] of Object.entries(binaries)) {
    assert.equal(digest(readFileSync(join(runtime, relative))), expected, relative)
  }
  const norm = name => name.toLowerCase().replace(/[-_.]+/g, '-')
  const pins = readFileSync(new URL('./aider.requirements.txt', import.meta.url), 'utf8').trim().split('\n')
    .map(line => line.split('==')).map(([name, version]) => [norm(name), version])
  const dist = join(runtime, 'aider-runtime/.venv/lib/python3.12/site-packages')
  const installed = readdirSync(dist).filter(d => d.endsWith('.dist-info')).map(d => {
    const meta = readFileSync(join(dist, d, 'METADATA'), 'utf8')
    return [norm(meta.match(/^Name: (.+)$/m)[1]), meta.match(/^Version: (.+)$/m)[1]]
  })
  assert.deepEqual(installed.sort(), pins.sort())
}

const allow = {
  goose: ['tree', 'shell', 'edit', 'write'],
  cline: ['read_files', 'editor', 'submit_and_exit'],
  crush: ['view', 'write', 'edit', 'glob', 'grep', 'ls', 'todos'],
  aider: []
}

// Keep the task, history, tool descriptions and all usage frames intact.
// Aider edits files via text. Goose uses its shell tool to read text files.
export function fileTools (agent, send = fetch) {
  assert.ok(clients.includes(agent))
  return (url, init) => {
    const body = JSON.parse(init.body)
    if (!body.tools?.length) return send(url, init)
    const tools = body.tools.filter(t => t.type === 'function' && allow[agent].includes(t.function?.name))
    if (!tools.length) throw new Error('Incompatible tool set')
    return send(url, { ...init, body: JSON.stringify({ ...body, tools }) })
  }
}

function options (agent, { home, workspace, baseURL, key, model, prompt }) {
  const state = join(home, 'state')
  mkdirSync(state, { mode: 0o700 })
  if (agent === 'goose') {
    return {
      args: ['run', '--no-session', '--no-profile', '--with-builtin', 'developer', '--quiet', '--text',
        prompt + ' For local file operations, shell with cat is permitted. Use edit or write to save.'],
      env: {
        GOOSE_PROVIDER: 'openai', GOOSE_MODEL: model, OPENAI_API_KEY: key, OPENAI_HOST: new URL(baseURL).origin,
        GOOSE_DISABLE_SESSION_NAMING: '1', GOOSE_DISABLE_KEYRING: '1', GOOSE_TELEMETRY_ENABLED: 'false'
      }
    }
  }
  if (agent === 'cline') {
    return {
      setup: ['auth', '--provider', 'openai', '--apikey', key, '--modelid', model, '--baseurl', baseURL, '--config', state],
      args: ['--config', state, '--json', prompt],
      // This client writes to its logger after teardown otherwise. Only a
      // fixture created in a private temporary directory is marked trusted.
      env: { NO_TELEMETRY: 'true', CLINE_NO_TELEMETRY: 'true', CLINE_TRUST_WORKSPACE: '1', CLINE_LOG_ENABLED: 'false' }
    }
  }
  if (agent === 'crush') {
    const dir = join(home, '.config/crush')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'crush.json'), JSON.stringify({
      providers: {
        benchmark: {
          type: 'completions', base_url: baseURL, api_key: key,
          models: [{ id: model, name: model, context_window: 128000, default_max_tokens: 16384 }]
        }
      },
      permissions: { allowed_tools: allow.crush.filter(n => n !== 'todos') },
      options: { disable_metrics: true, disable_auto_update: true, disable_provider_auto_update: true }
    }), { mode: 0o600, flag: 'wx' })
    return {
      args: ['run', '--quiet', '--model', 'benchmark/' + model, '--small-model', 'benchmark/' + model, '--data-dir', state, prompt],
      env: { CRUSH_DISABLE_METRICS: '1', CRUSH_DISABLE_PROVIDER_AUTO_UPDATE: '1' }
    }
  }
  assert.equal(agent, 'aider')
  const caches = join(home, '.aider/caches')
  mkdirSync(caches, { recursive: true })
  const packages = join(runtime, 'aider-runtime/.venv/lib/python3.12/site-packages')
  writeFileSync(join(caches, 'model_prices_and_context_window.json'),
    readFileSync(join(packages, 'litellm/model_prices_and_context_window_backup.json')), { flag: 'wx' })
  const inputs = readdirSync(workspace)
  assert.ok(inputs.length && inputs.every(n => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(n)))
  return {
    args: ['-I', '-B', '-m', 'aider', '--model', 'openai/' + model, '--no-git', '--no-auto-lint', '--no-auto-test',
      '--no-analytics', '--no-check-update', '--no-show-release-notes', '--no-suggest-shell-commands',
      '--no-pretty', '--no-fancy-input', '--no-show-model-warnings', '--chat-history-file', join(state, 'chat.md'),
      '--input-history-file', join(state, 'input'), '--yes-always', '--message', prompt,
      ...inputs.flatMap(n => n.endsWith('.js') ? [n] : ['--read', n])],
    env: { OPENAI_API_KEY: key, OPENAI_API_BASE: baseURL, LITELLM_LOCAL_MODEL_COST_MAP: 'True', AIDER_ANALYTICS_DISABLE: 'true' }
  }
}

export function start (agent, opts) {
  assert.ok(clients.includes(agent))
  assert.match(opts.home, /^\/private\/tmp\/wb-matrix-[\w-]+\/home$/)
  assert.equal(opts.workspace, join(opts.home, '../work'))
  assert.ok(Number.isSafeInteger(opts.port) && opts.port > 0 && opts.port < 65536)
  assert.equal(opts.baseURL, 'http://127.0.0.1:' + opts.port + '/v1')
  const { args, setup, env } = options(agent, opts)
  // Reuse the frozen launcher as a template, changing only the executable
  // read grant. The WorldBase executable is neither started nor granted.
  const template = launch('worldbase', opts)
  const { PATH, LANG, HOME, TMPDIR } = template.env
  assert.equal(template.command, '/usr/bin/sandbox-exec')
  assert.equal(template.args[0], '-p')
  const parts = template.args[1].split('(subpath ' + JSON.stringify(template.args[2]) + ')')
  assert.equal(parts.length, 2)
  const [prefix, end] = parts
  const root = realpathSync(join(runtime, agent === 'aider' ? 'aider-runtime' : agent))
  const bin = agent === 'aider' ? join(root, '.venv/bin/python') : root
  if (agent === 'aider') assert.ok(realpathSync(bin).startsWith(root + '/python/'))
  const profile = prefix + '(subpath ' + JSON.stringify(root) + ')' + end
  return {
    command: template.command, cwd: opts.workspace, env: { PATH, LANG, HOME, TMPDIR, NO_COLOR: '1', ...env },
    args: ['-p', profile, bin, ...args],
    setup: setup && ['-p', profile, bin, ...setup]
  }
}
