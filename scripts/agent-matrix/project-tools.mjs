// These arguments are only for an isolated, locally generated JS exercise.
// Keep project tests out of the file-only and nine-client comparisons.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export function enableChecks (args, env) {
  const index = args.indexOf('--allowed-tools')
  assert.ok(index > 0)
  args[index + 1] += ',coding_verify,coding_diagnose'
  const bundled = join(import.meta.dirname, '../../apps/electron/node_modules/pnpm/bin/pnpm.cjs')
  const useBundled = existsSync(bundled)
  const cli = useBundled ? bundled : process.env.PATH.split(':').map(p => join(p, 'npm')).find(existsSync)
  const runtime = dirname(dirname(realpathSync(cli)))
  const name = useBundled ? 'pnpm' : 'npm'
  assert.equal(basename(runtime), name)
  assert.equal(JSON.parse(readFileSync(join(runtime, 'package.json'))).name, name)
  if (useBundled) env.WORLDBASE_RUNTIME_PNPM = realpathSync(bundled)
  assert.equal(args[0], '-p')
  args[1] += '\n(allow file-read* (subpath ' + JSON.stringify(runtime) + '))'
}

// Inspect only the most recent request/receipt pair. Do not retain any
// arguments, paths, test output, prompts or model-generated text.
export function verificationSignals (body, expected) {
  const messages = body.messages || []
  const last = messages.findLastIndex(m => m.role === 'assistant')
  const checks = []
  for (const call of messages[last]?.tool_calls ?? []) {
    if (call.function?.name !== 'coding_verify' || !call.id) continue
    const reply = messages.slice(last + 1).find(m => m.role === 'tool' && m.tool_call_id === call.id)
    if (!reply) continue
    let verified = 'unavailable'
    try {
      const report = JSON.parse(reply.content)
      const [cmd] = report.outcomes
      if (report.outcomes.length === 1 && cmd.kind === 'test' && cmd.args?.join(' ') === 'run test' &&
          !cmd.timedOut && !cmd.cancelled && Number.isSafeInteger(cmd.exitCode)) {
        if (report.passed && cmd.exitCode === 0 && cmd.stdout.split(/\r?\n/).includes('Examples passed: ' + expected)) verified = 'passed'
        if (!report.passed && cmd.exitCode !== 0) verified = 'failed'
      }
    } catch {}
    checks.push(verified)
  }
  return checks
}
