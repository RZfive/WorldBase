// Keep the original CLI benchmarks and their grading unchanged. Additional
// public tasks have a separate source adapter and isolated repair checks.
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { data, grade as baseGrade, tasks as baseTasks } from './tasks.mjs'

export { data, sample } from './tasks.mjs'
const source = join(import.meta.dirname, 'public_cases.py')
const isPublic = id => /^(?:repair-|cell-)/.test(id)

export function tasks (ids) {
  if (!ids.includes('public') && !ids.some(isPublic)) return baseTasks(ids)
  const all = ids.length === 1 && ids[0] === 'public'
  if (!all && !ids.every(isPublic)) throw new Error('Run public tasks separately')
  const run = spawnSync('python3', [source, 'prepare', data], { encoding: 'utf8' })
  if (run.status !== 0) throw new Error(run.stderr || 'Missing public datasets or Python 3')
  const cases = JSON.parse(run.stdout)
  if (all) return cases
  return ids.map(id => {
    const task = cases.find(task => task.id === id)
    if (!task) throw new Error('Unknown public task ' + id)
    return task
  })
}

export function grade (task, workspace, onNativeMismatch) {
  if (!task.id.startsWith('repair-')) return baseGrade(task, workspace, onNativeMismatch)
  const entries = readdirSync(workspace)
  if (!entries.includes(task.output)) return 'missing'
  if (entries.length !== 1) return 'scope'
  const file = join(workspace, task.output)
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) return 'scope'
  const check = spawnSync('python3', [source, 'check', data, task.id], {
    input: readFileSync(file), timeout: 12000
  })
  return check.status === 0 ? 'pass' : check.status === 1 ? 'tests' : 'grader_error'
}
