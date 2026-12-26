import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { data } from './tasks.mjs'
import { hardOffice } from './hard_office.mjs'

export const policy = Object.freeze({ budget: 180000, maxOutput: 16384, timeoutMs: 360000, requests: 10, attempts: 2 })
export const participants = ['worldbase', 'pi', 'opencode', 'zcode', 'codex', 'gemini', 'kilo', 'qwen', 'kimi']
export const codeChecks = {
  'poly-book-store': 20, 'poly-bowling': 31, 'poly-connect': 10, 'poly-dominoes': 13,
  'poly-forth': 54, 'poly-go-counting': 11, 'poly-react': 14, 'poly-sgf-parsing': 23,
  'multi-ledger': 10, 'multi-dispatch': 9
}
export const challengeIds = Object.keys(codeChecks).flatMap((id, i) => [id, hardOffice[i].id])
const python = join(import.meta.dirname, 'hard_code.py')
const validFile = /^[A-Za-z0-9_-]+\.[a-z0-9]+$/

export function challenges () {
  const prepared = spawnSync('python3', [python, 'prepare', data], { encoding: 'utf8', timeout: 30000 })
  if (prepared.status !== 0) throw new Error('Check the pinned polyglot.tar.gz archive and Python environment')
  const entries = [...JSON.parse(prepared.stdout), ...hardOffice]
  if (entries.length !== challengeIds.length || new Set(challengeIds).size !== 20) throw new Error('Unexpected challenge count')
  return challengeIds.map(id => {
    const task = entries.find(entry => entry.id === id)
    if (task?.checks !== (codeChecks[id] ?? task?.outputs.length) || !task?.outputs.length ||
      ![...Object.keys(task.files), ...task.outputs].every(name => validFile.test(name))) throw new Error('Bad challenge ' + id)
    return task
  })
}

export function promptFor (task, feedback) {
  const constraints = task.domain === 'coding'
    ? 'Target CPython 3.9. Unit tests run independently after delivery.'
    : 'Use strict JSON. Preserve the requested types, file names, ordering and untouched text.'
  const request = [task.prompt, constraints, 'Work only in this directory using local file tools. Do not use the network, external services, code execution or extra files. Briefly report the result.']
  if (feedback) request.push('This is the second and final submission. The previous delivery failed check ' + feedback +
    '. Its files remain here. Inspect them and correct the full deliverable against the original request.')
  return request.join('\n')
}

// Reject duplicate keys instead of letting a later value silently hide an
// incorrect earlier one. Only tokenize once JSON.parse has accepted the syntax.
function parseValue (s) {
  const result = JSON.parse(s)
  const stack = []
  for (const [token, key] of s.matchAll(/("(?:[^"\\]|\\.)*")\s*:?|[{}[\]]/g)) {
    if (key) {
      if (token.endsWith(':')) {
        const current = stack.at(-1)
        const k = JSON.parse(key)
        if (current.has(k)) throw new Error('Duplicate JSON key')
        current.add(k)
      }
    } else if (token === '{' || token === '[') {
      if (stack.length > 40) throw new Error('Unexpected JSON depth')
      stack.push(new Set())
    } else stack.pop()
  }
  return result
}

function compare (actual, expected, key) {
  if (isDeepStrictEqual(actual, expected)) return null
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (actual.length !== expected.length) return key + '/length'
    return key + '/row-' + (1 + expected.findIndex((row, i) => !isDeepStrictEqual(row, actual[i])))
  }
  return key + '/value'
}

// Return only fixed categories, safe relative names and public check names.
// Never include the submitted contents or runtime diagnostics in feedback.
export function assess (task, workspace, capture = () => {}) {
  const writable = new Set(task.outputs)
  const files = readdirSync(workspace)
  const fail = (grade, feedback) => ({ grade, feedback })
  for (const name of files) {
    if (!writable.has(name) && !Object.hasOwn(task.files, name)) return fail('scope', 'unexpected_file')
    const stat = lstatSync(join(workspace, name))
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) return fail('scope', 'invalid_file')
  }
  for (const [name, original] of Object.entries(task.files)) {
    if (writable.has(name)) continue
    if (!files.includes(name) || !readFileSync(join(workspace, name)).equals(Buffer.from(original))) {
      return fail('source_changed', 'input_changed')
    }
  }
  const products = {}
  for (const name of writable) {
    if (!files.includes(name)) continue
    const bytes = readFileSync(join(workspace, name))
    const value = bytes.toString('utf8')
    if (!bytes.equals(Buffer.from(value))) return fail('scope', 'invalid_encoding')
    products[name] = value
  }
  capture(products)
  for (const name of writable) {
    if (!Object.hasOwn(products, name)) return fail('missing', name + '/missing')
  }
  if (task.domain === 'coding') {
    const check = spawnSync('python3', [python, 'check', data, task.id], {
      input: JSON.stringify(products), encoding: 'utf8', timeout: 65000
    })
    if (check.status === 0) return { grade: 'pass' }
    const test = check.stdout?.trim()
    if (check.status === 1 && /^(?:test_[A-Za-z0-9_]{1,180}|suite|module_load)$/.test(test)) return fail('tests', test)
    throw new Error('Sandbox grader unavailable')
  }
  for (const name of writable) {
    let actual = products[name]
    if (name.endsWith('.json')) {
      try { actual = parseValue(actual) } catch { return fail('invalid_json', name + '/invalid_json') }
    }
    const problem = compare(actual, task.expected[name], name)
    if (problem) return fail('value', problem)
  }
  return { grade: 'pass' }
}

export const measured = r => r.requests > 0 && !r.failure && ['input', 'output', 'cached'].every(k => Number.isSafeInteger(r[k]))
export const passed = r => measured(r) && r.status === 'ok' && !r.over && r.grade === 'pass'
export const canRevise = r => measured(r) && ['ok', 'incomplete'].includes(r.status) && !r.over &&
  r.input + r.output < policy.budget && ['tests', 'missing', 'invalid_json', 'value'].includes(r.grade)
