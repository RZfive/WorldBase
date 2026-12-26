import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assess, measured, participants, promptFor } from './hard.mjs'
import { data } from './tasks.mjs'
import { depthOffice } from './depth_office.mjs'

// No aggregate token ceiling. Request and wall-clock limits bound a stalled
// process. Every fresh repair uses the previous workspace and the same limits.
export const limits = Object.freeze({ budget: null, maxOutput: 32768, timeoutMs: 720000, requests: 10, attempts: 4 })
export const counts = { 'poly-forth': 54, 'poly-pov': 15, 'poly-tree-building': 13, reservations: 19 }
export const ids = Object.keys(counts).flatMap((id, i) => [id, depthOffice[i].id])
const grader = join(import.meta.dirname, 'depth_code.py')

function prepare (op) {
  const r = spawnSync('python3', [grader, op, data], { encoding: 'utf8', timeout: 30000 })
  if (r.status !== 0) throw new Error('Check the pinned Polyglot archive and Python setup')
  return JSON.parse(r.stdout)
}

export function cases () {
  const tasks = [...prepare('prepare'), ...depthOffice]
  if (tasks.length !== ids.length || new Set(ids).size !== 8) throw new Error('Unknown task set')
  return ids.map(id => {
    const task = tasks.find(t => t.id === id)
    if (!task || task.checks !== (counts[id] ?? 3) || !task.outputs.length ||
        new Set(task.outputs).size !== task.outputs.length ||
        ![...Object.keys(task.files), ...task.outputs].every(k => /^[A-Za-z0-9_-]+\.[a-z0-9]+$/.test(k))) throw new Error('Invalid task')
    return task
  })
}

export function checkNames () {
  const checked = prepare('checks')
  for (const [id, n] of Object.entries(counts)) {
    if (checked[id].length !== n || new Set(checked[id]).size !== n) throw new Error('Unexpected check count')
  }
  return checked
}

export function queue (agents = participants) {
  if (!agents.length || agents.some(a => !participants.includes(a)) || new Set(agents).size !== agents.length) {
    throw new Error('Use distinct client names')
  }
  return ids.flatMap((task, i) => {
    const offset = i % agents.length
    return agents.slice(offset).concat(agents.slice(0, offset)).map(agent => ({ task, agent }))
  })
}

export function eligible (r) {
  return measured(r) && !r.over && ['ok', 'incomplete'].includes(r.status) &&
    ['tests', 'missing', 'invalid_json', 'value'].includes(r.grade)
}

export function instructions (task, attempts) {
  const initial = promptFor(task)
  if (!attempts.length) return initial
  return [initial, 'Submission ' + (attempts.length + 1) + ' of ' + limits.attempts +
    '. Your previous files remain in place. Check the whole deliverable and correct the failed checks without regressing the rest.',
  ...attempts.map((a, i) => 'Failed checks on submission ' + (i + 1) + ': ' + a.feedback.join(', '))].join('\n')
}

function office (task, workspace, capture) {
  let files
  const full = assess(task, workspace, snapshot => { files = snapshot })
  if (full.grade === 'pass') return full
  if (!files) return { grade: full.grade, feedback: [full.feedback] }
  capture(files)
  // One diagnostic per failing file, never the expected or submitted value.
  const feedback = []
  for (const name of task.outputs) {
    const fixed = { ...files }
    delete fixed[name]
    const part = assess({ ...task, files: { ...task.files, ...fixed }, outputs: [name] }, workspace)
    if (part.feedback) feedback.push(part.feedback)
  }
  if (!feedback.includes(full.feedback)) throw new Error('Unstable workspace')
  return { grade: full.grade, feedback }
}

export function evaluate (task, workspace, capture = () => {}) {
  if (task.domain === 'office') return office(task, workspace, capture)
  const files = {}
  for (const name of readdirSync(workspace)) {
    if (!Object.hasOwn(task.files, name)) return { grade: 'scope', feedback: ['unexpected_file'] }
    const path = join(workspace, name)
    const info = lstatSync(path)
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536) return { grade: 'scope', feedback: ['invalid_file'] }
    const buf = readFileSync(path)
    const text = buf.toString('utf8')
    if (!buf.equals(Buffer.from(text))) return { grade: 'scope', feedback: ['invalid_encoding'] }
    files[name] = text
  }
  const products = {}
  for (const [name, content] of Object.entries(task.files)) {
    if (!task.outputs.includes(name)) {
      if (files[name] !== content) return { grade: 'source_changed', feedback: ['input_changed'] }
    } else if (Object.hasOwn(files, name)) products[name] = files[name]
  }
  const missing = task.outputs.filter(n => !Object.hasOwn(products, n))
  capture(products)
  if (missing.length) return { grade: 'missing', feedback: missing.map(n => n + '/missing') }
  const child = spawnSync('python3', [grader, 'check', data, task.id], {
    input: JSON.stringify(products), encoding: 'utf8', timeout: 65000, maxBuffer: 4096
  })
  if (child.status === 0) return { grade: 'pass' }
  if (child.status === 1) {
    const feedback = JSON.parse(child.stdout)
    if (Array.isArray(feedback) && feedback.length && feedback.length <= 4 &&
        feedback.every(s => /^(?:test_[A-Za-z0-9_]{1,180}|suite|module_load)$/.test(s))) {
      return { grade: 'tests', feedback }
    }
  }
  throw new Error('Isolated grader unavailable')
}
