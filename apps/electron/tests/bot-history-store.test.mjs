import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'

test('archive pages preserve older exchanges and decisions across restarts and follow Bot deletion', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-history-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new LongTermGoalStore(root)
  const goals = ['a','b'].map(id => ({ id, title: id, objective: 'Track', schedule: { kind: 'daily', timeOfDay: '09:00' } }))
  const createdAt = '2026-12-02T01:02:03.000Z'
  const snapshot = store.saveSnapshot({
    goals, conversations: [...goals, { id: 'goal_draft' }].flatMap(goal =>
      Array.from({ length: 102 }, (_, i) => ({
        id: goal.id + i, goalId: goal.id, content: 'message-' + i, role: i % 2 ? 'user' : 'assistant', createdAt,
        ...(i === 1 ? { images: ['data:image/png;base64,AAAA'] } : {})
      }))),
    changeSets: [{ id: 'change', goalId: 'a', sourceTurnId: 'a0', summary: 'Report', status: 'applied', createdAt }],
    capabilityRequests: [{ id: 'request', goalId: 'a', source: 'conversation', sourceTurnId: 'a0', status: 'approved',
      kind: 'trigger', payload: { kind: 'webhook', token: 'secret' }, title: 'Hook', summary: 'Notify', createdAt }]
  })
  assert.equal(fs.existsSync(path.join(root, 'bot-history.sqlite')), false)
  store.saveSnapshot({ ...snapshot, conversations: [], changeSets: [], capabilityRequests: [] })
  const reopened = new LongTermGoalStore(root)
  const records = []
  let page = reopened.getHistoryPage('a')
  assert.ok(page.next)
  assert.equal(page.snapshot.capabilityRequests[0].payload.token, undefined)
  assert.equal(page.snapshot.changeSets[0].sourceTurnId, 'a0')
  for (;;) {
    records.push(...page.snapshot.conversations)
    if (!page.next) break
    page = reopened.getHistoryPage('a', page.next)
  }
  assert.deepEqual(records, snapshot.conversations.filter(turn => turn.goalId === 'a'))
  assert.deepEqual(reopened.getHistoryPage('goal_draft').snapshot.conversations, [])
  reopened.saveSnapshot({ goals: [goals[1]] })
  assert.equal(reopened.getHistoryPage('b').snapshot.conversations[0].id, 'b0')
  reopened.saveSnapshot({ goals })
  assert.equal(reopened.getHistoryPage('a').snapshot.conversations.length, 0)
})
