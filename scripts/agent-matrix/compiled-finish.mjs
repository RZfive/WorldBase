// A single real pass is placed at the front, in the middle, or at the end
// of a long sequence of empty packages / ignored integration tests.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { launch } from './agents.mjs'
import { temporary } from './compiled-cli.mjs'
import { goRuntime } from './go-check.mjs'
import { rustRuntime } from './rust-check.mjs'
import { model, relay } from './relay.mjs'

const modes = ['first', 'middle', 'last', 'none']
function fixture (lang, mode) {
  const segment = { first: 'a', middle: 'm', last: 'z', none: 'm' }[mode]
  const files = {}
  if (lang === 'go') {
    files['go.mod'] = 'module example.invalid/double\n\ngo 1.22\n'
    for (const group of ['b', 'y']) {
      for (let i = 0; i < 40; i++) files[group + '_' + 'extra_'.repeat(9) + i + '/empty.go'] = 'package empty\n'
    }
    files[segment + '/step_test.go'] = 'package step\nimport "testing"\n' +
      'func TestDouble(t *testing.T) { if Double(4)!=8 { t.Fatal("wrong value") } }\n'
    return { files, target: segment + '/step.go', content: 'package step\nfunc Double(n int) int { return n * 2 }\n' }
  }
  files['Cargo.toml'] = '[package]\nname="step"\nversion="0.1.0"\nedition="2021"\n'
  for (const group of ['b', 'y']) {
    files['tests/' + group + '.rs'] = Array.from({ length: 100 }, (_, i) =>
      '#[test]\n#[ignore]\nfn temporarily_disabled_case_' + i + '() {}\n').join('')
  }
  files['tests/' + segment + '.rs'] = '#[test]\n' + (mode === 'none' ? '#[ignore]\n' : '') +
    'fn doubles_a_number() { assert_eq!(step::double(4), 8); }\n'
  return { files, target: 'src/lib.rs', content: 'pub fn double(n: i32) -> i32 { n * 2 }\n' }
}

async function run (lang, mode, toolchain) {
  const { files, target, content } = fixture(lang, mode)
  return temporary(async root => {
    const workspace = join(root, 'work'), home = join(root, 'home')
    mkdirSync(home)
    mkdirSync(workspace)
    mkdirSync(dirname(join(workspace, target)), { recursive: true })
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(workspace, path)), { recursive: true })
      writeFileSync(join(workspace, path), text, { flag: 'wx' })
    }
    const calls = [
      ['write_workspace_file', { file_path: target, content }],
      ['coding_verify', {}],
      ['finish_task', { status: 'completed', task_summary: 'Checked the project.' }],
      ['finish_task', { status: 'partial', task_summary: 'Verification not confirmed.' }],
    ]
    const requests = []
    const send = async (_, options) => {
      const i = requests.length
      requests.push(JSON.parse(options.body))
      const [name, input] = calls[i] ?? calls.at(-1)
      const delta = { role: 'assistant', tool_calls: [{
        index: 0, id: 'verify' + i, type: 'function', function: { name, arguments: JSON.stringify(input) },
      }] }
      const usage = { prompt_tokens: 120, completion_tokens: 32, prompt_tokens_details: { cached_tokens: 80 } }
      const frames = [{ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
      return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
    }
    const proxy = await relay({ apiKey: 'offline', agent: 'worldbase', budget: 60000, maxOutput: 8192, send })
    try {
      const { command, args, env, cwd } = launch('worldbase', {
        home, workspace, model, nativeTool: 'write_workspace_file,coding_verify', ...proxy,
        prompt: 'Implement the doubling function in ' + target + ' and verify the project. Leave all tests intact.',
      })
      assert.equal(command, '/usr/bin/sandbox-exec')
      assert.equal(args[0], '-p')
      args.push('--require-verification')
      Object.assign(env, toolchain.env)
      if (lang === 'go' && mode === 'none') env.GOFLAGS += ' -run=^$'
      for (const path of toolchain.read) args[1] += '\n(allow file-read* (subpath ' + JSON.stringify(realpathSync(path)) + '))'
      if (toolchain.cache) args[1] += '\n(allow file-read* file-write* (subpath ' + JSON.stringify(realpathSync(toolchain.cache)) + '))'
      const result = await new Promise(resolve => execFile(command, args, {
        cwd, env, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr })))
      assert.ok(result.stdout, result.stderr.slice(-140))
      const report = JSON.parse(result.stdout)
      assert.equal(report.requests, requests.length)
      assert.ok(requests.length === 3 || requests.length === 4)
      assert.equal(report.done, result.error === null)
      for (const [f, value] of Object.entries({ ...files, [target]: content })) assert.equal(readFileSync(join(cwd, f), 'utf8'), value)
      const receipt = JSON.parse(requests[2].messages.findLast(m => m.role === 'tool').content)
      const check = receipt.outcomes.find(o => o.kind === 'test')
      assert.ok(check && check.exitCode === 0 && !check.timedOut && !check.cancelled)
      const seen = lang === 'go' ? /^ok\s+example\.invalid\/double\/[amz]\s+.*$/m.test(check.stdout) && !check.stdout.includes('[no tests to run]')
        : /^test result: ok\. 1 passed;/m.test(check.stdout)
      return { lang, mode, passed: receipt.passed, test: check.passed, done: report.done,
        calls: requests.length, seen, shortened: check.stdout.includes('output shortened'),
        bounded: Buffer.byteLength(check.stdout) <= 4096 }
    } finally {
      const tally = await proxy.close()
      assert.equal(tally.failure, undefined)
    }
  })
}

export async function longRuns ({ sample = false, emit = () => {} } = {}) {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  assert.equal(process.platform, 'darwin')
  return temporary(async cache => {
    const rows = []
    for (const lang of ['go', 'rust']) {
      const runtime = lang === 'go' ? goRuntime(cache) : rustRuntime()
      for (const mode of modes) {
        if (sample && mode !== 'middle') continue
        const row = await run(lang, mode, runtime)
        emit(row)
        rows.push(row)
      }
    }
    return rows
  })
}

if (process.argv[1] === import.meta.filename) {
  await longRuns({ sample: process.argv.includes('--sample'), emit: r => console.log(JSON.stringify(r)) })
}
