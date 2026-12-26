// A new single-submission cohort. Keep the older experiment and its
// frozen runner intact. No failing test names or answer data enter prompts.
import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assess, participants, policy } from './hard.mjs'
import { data } from './tasks.mjs'

export const settings = Object.freeze({ ...policy, attempts: 1 })
export const jsChecks = { poker: 28, 'rest-api': 9, tournament: 12, 'word-search': 22, rectangles: 14, zipper: 19 }
export const bookIds = ['71-30', '444-27', '177-6', '413-15', '382-29', '560-12']
export const ids = Object.keys(jsChecks).flatMap((k, i) => ['js-' + k, 'book-' + bookIds[i]])
const bookFiles = [1, 2, 3].map(i => 'result' + i + '.json')

function fixture (operation) {
  const p = spawnSync('python3', [join(import.meta.dirname, 'unseen.py'), operation, data],
    { timeout: 30000, encoding: 'utf8' })
  if (p.status !== 0) throw new Error('Check pinned archives and openpyxl installation')
  return JSON.parse(p.stdout)
}

export function inputs () {
  const tasks = fixture('prepare')
  if (!isDeepStrictEqual(tasks.map(t => t.id), ids)) throw new Error('Unexpected evaluation order')
  for (const t of tasks) {
    const coding = t.id.startsWith('js-')
    const name = t.id.slice(3)
    const outputs = coding ? [name + '.js'] : bookFiles
    const files = coding ? ['INSTRUCTIONS.md', ...outputs] : [1, 2, 3].map(n => 'input' + n + '.json')
    if (t.domain !== (coding ? 'coding' : 'office') || t.checks !== (coding ? jsChecks[name] : 3) ||
      !isDeepStrictEqual(Object.keys(t.files), files) || !isDeepStrictEqual(t.outputs, outputs) ||
      ![...files, ...outputs].every(f => t.prompt.includes(f))) throw new Error('Bad fixture ' + t.id)
  }
  return tasks
}

export function schedule (agents = participants) {
  if (!agents.length || new Set(agents).size !== agents.length || agents.some(n => !participants.includes(n))) {
    throw new Error('Choose distinct clients')
  }
  return ids.flatMap((task, i) => {
    const offset = i % agents.length
    return agents.slice(offset).concat(agents.slice(0, offset)).map(agent => ({ task, agent }))
  })
}

export function instructions (task) {
  const runtime = task.domain === 'coding'
    ? 'Target isolated ECMAScript modules. Only built-in ECMAScript globals are available. No Node or web globals such as process, require, URL or URLSearchParams. Unit tests run separately after delivery.'
    : 'Keep numbers numeric, preserve text and null values. Deliver every required file.'
  return [task.prompt, runtime, 'Work only in this directory using local file tools. No code execution, network, external services or extra files. Briefly report the result.'].join('\n')
}

export function checkJS (name, submission, checks) {
  if (!Object.hasOwn(jsChecks, name) || checks.count !== jsChecks[name]) throw new Error('Unknown suite')
  const r = spawnSync('python3', [join(import.meta.dirname, 'unseen_sandbox.py'), process.execPath], {
    input: JSON.stringify({ name, count: checks.count, spec: checks.spec, submission }),
    timeout: 10000, maxBuffer: 4096, killSignal: 'SIGKILL'
  })
  if (r.status === 0) return 'pass'
  if (r.status === 1) return 'tests'
  throw new Error('Isolated JavaScript grading unavailable')
}

export function graders () {
  const checks = fixture('checks')
  for (const name of Object.keys(jsChecks)) {
    if (checkJS(name, checks[name].proof, checks[name]) !== 'pass') throw new Error('Reference failed ' + name)
  }
  return checks
}

export function gradeSubmission (task, workspace, checks) {
  if (task.domain === 'office') {
    // The regular scope and source checks still cover the whole workspace.
    // Grade each projection also to distinguish a partial set from a complete set.
    let products
    const { grade } = assess(task, workspace, snapshot => { products = snapshot })
    if (['scope', 'source_changed'].includes(grade)) return { grade }
    const files = task.outputs.map(name => {
      const fixed = { ...products }
      delete fixed[name]
      return assess({ ...task, files: { ...task.files, ...fixed }, outputs: [name] }, workspace).grade
    })
    if ((grade === 'pass') !== files.every(g => g === 'pass')) throw new Error('Inconsistent workbook grading')
    return { grade, files }
  }
  const [out] = task.outputs
  const files = readdirSync(workspace)
  for (const file of files) {
    if (!Object.hasOwn(task.files, file)) return { grade: 'scope' }
    const s = lstatSync(join(workspace, file))
    if (!s.isFile() || s.nlink !== 1 || s.size > 65536) return { grade: 'scope' }
  }
  if (!files.includes('INSTRUCTIONS.md') ||
    !readFileSync(join(workspace, 'INSTRUCTIONS.md')).equals(Buffer.from(task.files['INSTRUCTIONS.md']))) {
    return { grade: 'source_changed' }
  }
  if (!files.includes(out)) return { grade: 'missing' }
  const raw = readFileSync(join(workspace, out))
  const text = raw.toString('utf8')
  if (!raw.equals(Buffer.from(text))) return { grade: 'scope' }
  const name = task.id.slice(3)
  return { grade: checkJS(name, text, checks[name]) }
}
