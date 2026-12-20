import type { ComposerTranslation } from 'vue-i18n'
import type { BotCapabilityRequestStatus } from '../../../../shared/bot-capability-request-types'
import type {
  LongTermGoalChangeSet, LongTermGoalConversationTurn, LongTermGoalDailyReview, LongTermGoalRun, LongTermGoalSnapshot
} from '../../../../shared/long-term-goal-types'
import { describeBotRequest, describeBotSchedule } from './bot-request'

interface Decision {
  id: string
  at: string
  title: string
  detail: string
  status?: LongTermGoalChangeSet['status'] | BotCapabilityRequestStatus
}

export interface BotHistoryEntry {
  id: string
  at: string
  turns: LongTermGoalConversationTurn[]
  run?: LongTermGoalRun
  review?: LongTermGoalDailyReview
  decisions: Decision[]
}

function distinctLines (values: (string | undefined)[]) {
  return [...new Set(values.filter(Boolean))].join('\n')
}

/** Keep an exchange and its decisions together, even when confirmation came much later. */
export function botHistory (
  goalId: string, snapshot: LongTermGoalSnapshot | null, t: ComposerTranslation, locale: string,
  pages: LongTermGoalSnapshot[] = []
): BotHistoryEntry[] {
  // Prefer the live snapshot over older copies of a decision or run in overlapping pages.
  const sources = snapshot ? [snapshot, ...pages] : pages
  function collect<T extends { goalId: string; id: string }> (select: (source: LongTermGoalSnapshot) => T[] | undefined) {
    const items = new Map<string, T>()
    for (const source of sources) {
      for (const item of select(source) || []) {
        if (item.goalId === goalId && !items.has(item.id)) items.set(item.id, item)
      }
    }
    return [...items.values()]
  }
  const entries: BotHistoryEntry[] = []
  const byTurn = new Map<string, BotHistoryEntry>()
  const byChange = new Map<string, BotHistoryEntry>()
  const byRun = new Map<string, BotHistoryEntry>()
  // Snapshots are newest first, including when a reply and its prompt share a timestamp.
  const turns = collect(source => source.conversations).reverse().sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const turn of turns) {
    const last = entries.at(-1)
    const row: BotHistoryEntry = turn.role === 'assistant' && last?.turns.at(-1)?.role === 'user'
      ? last
      : { id: 'chat-' + turn.id, at: turn.createdAt, turns: [], decisions: [] }
    if (row !== last) entries.push(row)
    row.at = turn.createdAt
    row.turns.push(turn)
    byTurn.set(turn.id, row)
    if (turn.appliedChangeId) byChange.set(turn.appliedChangeId, row)
  }

  const reviews = new Map(collect(source => source.reviews).map(item => [item.runId, item]))
  for (const run of collect(source => source.runs)) {
    const row = { id: 'run-' + run.id, at: run.startedAt, turns: [], run, review: reviews.get(run.id), decisions: [] }
    byRun.set(run.id, row)
    entries.push(row)
  }

  function addDecision (decision: Decision, source?: BotHistoryEntry) {
    if (!source) {
      entries.push({ id: decision.id, at: decision.at, turns: [], decisions: [decision] })
      return
    }
    source.decisions.push(decision)
    if (decision.at > source.at) source.at = decision.at
  }
  for (const change of collect(source => source.changeSets)) {
    const after = change.after
    // Older change sets could point to the previous turn. The reply's own ID wins.
    addDecision({
      id: 'plan-' + change.id, at: change.appliedAt || change.createdAt, status: change.status,
      title: t('chatUi.botHistory.plan'),
      detail: distinctLines([
        change.summary, after?.title, after?.objective, describeBotSchedule(after?.schedule, t, locale),
        after?.todayFocus, ...(after?.nextTasks || []).map(task => task.title)
      ])
    }, byChange.get(change.id) || byTurn.get(change.sourceTurnId))
  }
  for (const request of collect(source => source.capabilityRequests)) {
    // Never stringify a request payload or activity metadata into history or its search index.
    addDecision({
      id: 'request-' + request.id, at: request.resolvedAt || request.createdAt, status: request.status,
      title: describeBotRequest(request, t),
      detail: distinctLines([request.title, request.summary, request.reason])
    }, request.source === 'run' ? byRun.get(request.sourceRunId || '') : byTurn.get(request.sourceTurnId || ''))
  }
  for (const item of collect(source => source.activities)) {
    if (item.actor !== 'user') continue
    // Intervention answers also appear in the conversation as stand-alone user turns.
    if (item.type === 'user_decision') {
      const reply = turns.find(turn => turn.role === 'user' && turn.content === item.details &&
        Math.abs(Date.parse(turn.createdAt) - Date.parse(item.createdAt)) < 1000)
      addDecision({
        id: 'action-' + item.id, at: item.createdAt, title: item.title,
        detail: reply ? item.summary : distinctLines([item.summary, item.details])
      }, reply ? byTurn.get(reply.id) : undefined)
    } else if (item.type === 'goal_changed' && !item.details) {
      addDecision({ id: 'action-' + item.id, at: item.createdAt, title: item.title, detail: item.summary })
    }
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at))
}
