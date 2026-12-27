// Optional read-only preflight. Never open a model session or change whether
// a subscription can draw on a paid balance. Keep it outside pinned runners.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const url = 'https://opencode.ai/inference/go/v1/usage'
const windows = ['rolling', 'weekly', 'monthly']

export async function allowance (key, send = fetch) {
  if (typeof key !== 'string' || !key.trim() || /\s/.test(key)) throw new Error('Missing Go credential')
  let response
  try {
    response = await send(url, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + key }
    })
  } catch {
    throw new Error('Go usage request failed')
  }
  if (!response.ok) {
    const status = Number.isInteger(response.status) ? response.status : 'unknown'
    throw new Error('Go usage HTTP ' + status)
  }
  // Only validated meter fields can be printed. Never echo the response
  // body, exception details, authorization header, or user/account IDs.
  try {
    const { usage } = await response.json()
    const meters = windows.map(window => {
      const { status, percent, resetsAt } = usage[window]
      if (!['ok', 'rate-limited'].includes(status) || !Number.isInteger(percent) ||
          percent < 0 || percent > 100 || typeof resetsAt !== 'string' ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(resetsAt)) throw new Error()
      return { window, status, percent, resetsAt: new Date(resetsAt).toISOString() }
    })
    const blocked = meters.filter(m => m.status === 'rate-limited')
    return {
      meters,
      available: !blocked.length,
      checkAfter: blocked.length ? blocked.map(m => m.resetsAt).sort().at(-1) : null
    }
  } catch {
    throw new Error('Invalid Go usage data')
  }
}

if (import.meta.filename === process.argv[1]) {
  if (process.argv.length !== 3 || !['--opencode-auth', '--env'].includes(process.argv[2])) {
    console.error('Use --opencode-auth or --env to check the Go subscription')
    process.exitCode = 1
  } else {
    let key
    try {
      key = process.argv[2] === '--env' ? process.env.WORLDBASE_E2E_API_KEY
        : JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    } catch { /* Invalid local JSON must not reach stderr. */ }
    try {
      const result = await allowance(key)
      console.log(JSON.stringify(result, null, 2))
      if (!result.available) process.exitCode = 2
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
