import test from 'node:test'
import assert from 'node:assert/strict'
import { controlDesktopBot, desktopTaskRows, trackStudioGeneration } from '../electron/main-process/task-link.ts'

test('only host titles and actions cross the task link, no command lines, prompts or provider data', async () => {
  const goals = [
    { id: 'g1', title: 'Daily brief', status: 'active', objective: 'private', providerId: 'private', lastRunStatus: 'running' },
    { id: 'g2', title: 'Backlog', status: 'paused' },
    { id: 'g3', title: 'private', status: 'archived' }
  ]
  const sources = {
    longTermGoalService: { listGoals: () => goals },
    terminalManager: { listSessions: () => [{ id: 'term', exited: false, cwd: '/private' }] },
    listCreativeCanvasVideos: async () => [{ id: 'movie', status: 'error', src: 'private', generation: { prompt: 'private' } }]
  }
  const rows = await desktopTaskRows(sources)
  assert.deepEqual(rows.map(row => [row.kind, row.status, row.actions]), [
    ['bot', 'running', ['pause']], ['bot', 'paused', ['resume']], ['terminal', 'running', undefined], ['video', 'failed', undefined]
  ])
  assert.ok(!JSON.stringify(rows).includes('private'))
})

test('only the desktop goal service can perform a current Bot action', () => {
  const seen = []
  const goal = { id: 'g', title: 'Availability', status: 'active' }
  const sources = { longTermGoalService: {
    getGoal: id => id === goal.id ? goal : null,
    runGoalNow: id => { seen.push([id, 'run']); return { status: 'running' } },
    setGoalStatus: (id, status) => { seen.push([id, status]); return Object.assign(goal, { status }) }
  } }
  const act = (action, args = {}) => controlDesktopBot(sources, { id: 'g', kind: 'bot', action, ...args })
  assert.equal(act('pause', { id: 'other' }), false)
  assert.equal(act('run', { kind: 'terminal' }), false)
  assert.equal(act('delete'), false)
  assert.equal(act('pause'), true)
  assert.equal(act('pause'), false)
  assert.equal(act('run'), false)
  assert.equal(act('resume'), true)
  assert.equal(act('run'), true)
  assert.deepEqual(seen, [['g', 'paused'], ['g', 'active'], ['g', 'run']])
})

test('tracked Studio work disappears on completion or error without retrying', async () => {
  let attempts = 0
  await assert.rejects(trackStudioGeneration(async () => {
    attempts++
    assert.equal((await desktopTaskRows({}))[0].status, 'running')
    throw new Error('provider offline')
  }), /offline/)
  assert.equal(attempts, 1)
  assert.equal(await trackStudioGeneration(async () => 8), 8)
  assert.deepEqual(await desktopTaskRows({}), [])
})
