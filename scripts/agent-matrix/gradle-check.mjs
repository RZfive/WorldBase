// Fresh macOS profile per run. Only local Gradle / JUnit worker sockets and
// a scripted model on loopback are reachable. No repository wrappers run.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { launch } from './agents.mjs'
import { temporary } from './compiled-cli.mjs'
import { model, relay } from './relay.mjs'
import { data } from './tasks.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const lock = JSON.parse(readFileSync(new URL('gradle.lock.json', import.meta.url)))
export const modes = ['starter', 'reference', 'absent', 'disabled', 'lenient', 'expanded']

export function cases () {
  const text = execFileSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'gradle_checks.py'), join(data, 'polyglot.tar.gz')],
    { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 30000 })
  return JSON.parse(text)
}

export function runtime () {
  const java = realpathSync(process.env.JAVA_HOME)
  const gradle = realpathSync(process.env.GRADLE_HOME)
  assert.ok(existsSync(join(gradle, 'lib/gradle-core-8.14.jar')))
  assert.ok(readFileSync(join(java, 'release'), 'utf8').includes('JAVA_VERSION="21.0.9"'))
  const jars = lock.map(({ path, sha256 }) => {
    const file = realpathSync(join(data, 'gradle-jars', basename(path)))
    assert.equal(sha(readFileSync(file)), sha256, path)
    return file
  })
  return { java, gradle, jars }
}

function sources (name, project, mode, jars) {
  const tests = mode === 'absent' ? {} : { ...project.tests }
  if (mode === 'expanded') {
    for (const [file, text] of Object.entries(tests)) {
      // Only remove Exercism's standalone enable-me annotations. Keep line numbers.
      tests[file] = text.replace(/^[ \t]*@Disabled(?:\("Remove to run(?: test)?\.?"\))?[ \t]*$/gm, '')
      assert.doesNotMatch(tests[file], /@Disabled\b/)
    }
  }
  const src = mode === 'starter' || mode === 'lenient' ? project.starter : project.reference
  const fixtures = jars.map(file => JSON.stringify(file))
  const main = name === 'hangman' ? fixtures.slice(3, 5) : name === 'rest-api' ? fixtures.slice(5) : []
  return {
    'settings.gradle': "rootProject.name='exercise'\n",
    'build.gradle': [
      'plugins { id "java" }', 'dependencies {',
      ...(main.length ? ['    implementation files(' + main.join(',') + ')'] : []),
      '    testImplementation files(' + fixtures.slice(0, 3).join(',') + ')', '}',
      'test {', '    useJUnitPlatform()',
      ...(mode === 'disabled' ? ['    enabled = false'] : []),
      ...(mode === 'lenient' ? ['    ignoreFailures = true'] : []),
      '    maxHeapSize = "256m"', '    testLogging {',
      '        exceptionFormat = "full"', '        showStandardStreams = true',
      '        events = ["passed", "failed", "skipped"]', '    }', '}', '',
    ].join('\n'), ...src, ...tests,
  }
}

function prepare (root, toolchain, files, proxy) {
  const { java, gradle, jars } = toolchain
  const home = join(root, 'home')
  const workspace = join(root, 'work')
  mkdirSync(home)
  mkdirSync(workspace)
  for (const [path, value] of Object.entries(files)) {
    const dest = resolve(workspace, path)
    assert.ok(relative(workspace, dest) === path && !path.split('/').includes('..'))
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, value, { flag: 'wx' })
  }
  const output = launch('worldbase', { home, workspace, nativeTool: 'coding_verify', model, ...proxy,
    prompt: 'Run the local project checks, without changing the files.' })
  assert.equal(output.command, '/usr/bin/sandbox-exec')
  assert.equal(output.args[0], '-p')
  for (const path of [java, gradle, ...jars]) {
    output.args[1] += '\n(allow file-read* (subpath ' + JSON.stringify(path) + '))'
  }
  output.args[1] += '\n(allow network-bind (local ip "localhost:*"))' +
    '\n(allow network-inbound (local ip "localhost:*"))\n(allow network-outbound (remote ip "localhost:*"))'
  const bin = join(home, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gradle'), '#!/bin/sh\nexec "$GRADLE_HOME/bin/gradle" --offline --no-daemon --console=plain "$@"\n',
    { mode: 0o700, flag: 'wx' })
  Object.assign(output.env, {
    JAVA_HOME: java, GRADLE_HOME: gradle, GRADLE_USER_HOME: join(home, 'gradle'),
    GRADLE_OPTS: '-Dorg.gradle.workers.max=2 -Dorg.gradle.daemon=false',
    JAVA_TOOL_OPTIONS: '-Djava.net.preferIPv4Stack=true -Duser.home=' + home + ' -Djava.io.tmpdir=' + join(home, 'tmp'),
    PATH: bin + ':' + join(java, 'bin') + ':/usr/bin:/bin:/usr/sbin:/sbin'
  })
  return output
}

function counts (workspace) {
  const dir = join(workspace, 'build', 'test-results', 'test')
  const result = { tests: 0, skipped: 0, failures: 0, errors: 0 }
  if (!existsSync(dir)) return result
  for (const file of readdirSync(dir).filter(f => /^TEST-.*\.xml$/.test(f))) {
    const suite = readFileSync(join(dir, file), 'utf8').match(/<testsuite\s[^>]*>/)?.[0]
    assert.ok(suite)
    for (const key of Object.keys(result)) {
      const value = Number(suite.match(new RegExp(' ' + key + '="([0-9]+)"'))?.[1])
      assert.ok(Number.isSafeInteger(value))
      result[key] += value
    }
  }
  return result
}

async function observe (files, toolchain) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  return temporary(async root => {
    const messages = []
    const send = async (_, options) => {
      const i = messages.length
      messages.push(JSON.parse(options.body))
      const action = i ? { name: 'finish_task', arguments: JSON.stringify({ status: 'partial', task_summary: 'End of observation.' }) }
        : { name: 'coding_verify', arguments: '{}' }
      const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'j' + i, type: 'function', function: action }] }
      const usage = { prompt_tokens: 120, completion_tokens: 32, prompt_tokens_details: { cached_tokens: 80 } }
      const frames = [{ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
      return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
    }
    const proxy = await relay({ apiKey: 'offline', agent: 'worldbase', budget: 60000, maxOutput: 8192, send })
    try {
      const { command, args, cwd, env } = prepare(root, toolchain, files, proxy)
      const result = await new Promise(resolve => execFile(command, args, {
        cwd, env, timeout: 180000, maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr })))
      assert.ok(result.stdout, result.stderr.slice(-240))
      assert.equal(messages.length, 2)
      assert.equal(JSON.parse(result.stdout).requests, 2)
      for (const [path, value] of Object.entries(files)) assert.equal(sha(readFileSync(join(cwd, path))), sha(value))
      const text = messages[1].messages.findLast(m => m.role === 'tool').content
      return { text, summary: counts(cwd) }
    } finally {
      const usage = await proxy.close()
      assert.equal(usage.failure, undefined)
    }
  })
}

export function inspect (name, mode, { text, summary }) {
  let receipt = null
  try { receipt = JSON.parse(text) } catch {}
  const codes = receipt?.outcomes.map(o => o.exitCode) ?? null
  const check = receipt?.outcomes.find(o => o.kind === 'test')
  if (receipt) {
    assert.ok(receipt.outcomes.every(o => o.program === 'gradle' && !o.timedOut && !o.cancelled))
    assert.equal(receipt.outcomes[0].kind, 'typecheck')
  }
  const task = check?.stdout.match(/^> Task :test(?: ([A-Z-]+))?[ \t]*\r?$/m)
  return { name, mode, ...summary, codes, task: task ? task[1] ?? 'ran' : null,
    accepted: receipt?.passed ?? null, diagnostic: receipt?.diagnostics.some(d => /^gradle_test_/.test(d.code)) ?? false,
    size: [...text].length > 30000 ? 'oversized' : 'bounded' }
}

export async function runJava ({ only = '', mode = '', observeRow = () => {} } = {}) {
  const projects = cases()
  const toolchain = runtime()
  assert.ok(!mode || modes.includes(mode))
  assert.ok(!only || Object.hasOwn(projects, only))
  const rows = []
  for (const [name, project] of Object.entries(projects)) {
    if (only && name !== only) continue
    for (const variant of modes) {
      if (mode && variant !== mode) continue
      const files = sources(name, project, variant, toolchain.jars)
      const result = await observe(files, toolchain)
      const row = inspect(name, variant, result)
      observeRow(row)
      rows.push(row)
    }
  }
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { only: { type: 'string' }, mode: { type: 'string' } } })
  await runJava({ ...values, observeRow: row => console.log(JSON.stringify(row)) })
}
