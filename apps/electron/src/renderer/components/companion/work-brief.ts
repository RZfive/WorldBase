import { briefExcerpt, type BriefContext, type BriefContextRequest, type BriefConversation } from '../../../shared/companion-brief.js'
import type { QuickAskRequest } from '../../../shared/quick-ask.js'
import { workPriority, type WorkItem } from './activity'

export type BriefModel = Pick<QuickAskRequest, 'providerId' | 'model' | 'reasoningStrength' | 'temperature'>
interface BriefRow extends WorkItem {
  turns?: BriefConversation['turns']
  result?: string
}
export interface WorkBrief {
  recent: string
  conclusions: string
  actions: { row: WorkItem; text: string }[]
}

const needsAttention = (item: WorkItem) => workPriority(item.phase) < 2
const plainText = (value: unknown, limit: number) => typeof value === 'string' ? briefExcerpt(value, limit) : ''

export function briefContextRequest (companionId: string, current: WorkItem[]): BriefContextRequest {
  const handoffs = current.flatMap(({ task, phase }) =>
    task?.sourceId === companionId && (phase === 'completed' || phase === 'partial')
      ? [{ taskId: task.taskId, conversationId: task.conversationId }] : [])
  const reports = current.flatMap(({ target, phase }) =>
    target.kind === 'report' && target.reportId && phase !== 'running'
      ? [{ id: target.id, reportId: target.reportId }] : [])
  const bots = current.flatMap(({ target }) => target.kind === 'bot' ? [{ id: target.id, reportId: target.reportId }] : [])
  return { companionId, handoffs: handoffs.slice(0, 6), reports: reports.slice(0, 6), bots: bots.slice(0, 4) }
}

function addEvidence (rows: BriefRow[], context: BriefContext) {
  for (const row of rows) {
    if (row.task) row.result = context.handoffs.find(item => item.taskId === row.task?.taskId)?.result
    if (row.target.kind === 'report') {
      row.result = context.reports.find(r => r.id === row.target.id && r.reportId === row.target.reportId)?.result
    }
  }
  // Read chats are absent from desktop notifications. They still contain the
  // work and decisions most relevant to the summary. Do not create reminders.
  for (const chat of context.conversations) {
    if (!chat.turns.length) continue
    const existing = rows.find(row => !row.task && row.target.kind === 'conversation' && row.target.id === chat.id)
    if (existing) existing.turns = chat.turns
    else rows.push({
      key: 'conversation:' + chat.id, target: { kind: 'conversation', id: chat.id },
      phase: 'completed', title: chat.title, time: Date.parse(chat.updatedAt), turns: chat.turns
    })
  }
  for (const bot of context.bots) {
    const existing = rows.find(row => row.target.kind === 'bot' && row.target.id === bot.id)
    if (existing) {
      if (existing.target.reportId && existing.target.reportId !== bot.reportId) continue
      if (existing.phase !== 'running') existing.result = bot.result
    } else rows.push({
      key: 'bot:' + bot.id, target: { kind: 'bot', id: bot.id, reportId: bot.reportId },
      phase: 'completed', title: bot.title, time: Date.parse(bot.time), result: bot.result
    })
  }
}

export function briefInput (current: WorkItem[], locale: string, model: BriefModel = {}, context?: BriefContext) {
  // Reserve space for outcomes even with a long backlog of unresolved receipts.
  const pending = current.filter(needsAttention).slice(0, 12)
  // Streaming timestamps can change with every token.
  const running = current.filter(row => row.phase === 'running').sort((a, b) => a.key.localeCompare(b.key))
  const progress = current.filter(row => !needsAttention(row) && row.phase !== 'running')
    .sort((a, b) => b.time - a.time)
  const rows: BriefRow[] = [...pending, ...running.slice(0, 6), ...progress.slice(0, 12)].map(row => ({ ...row }))
  if (context) addEvidence(rows, context)
  const records = rows.map((row, index) => ({
    number: index + 1,
    title: plainText(row.title, 100),
    kind: row.task ? 'handoff' : row.target.kind,
    status: row.turns && row.phase === 'completed' ? 'answered' : row.phase,
    needsAttention: needsAttention(row), attention: row.attention,
    time: row.time && row.phase !== 'running' ? new Date(row.time).toJSON() : undefined,
    turns: row.turns?.map(({ user, assistant }) => ({ user, assistant })),
    result: row.result
  }))
  const request: QuickAskRequest = {
    ...model,
    mode: 'companion-briefing',
    question: locale.startsWith('zh')
      ? '请用中文写工作简报。进展和结论各用一两句话，每项待办用一句话。'
      : 'Write an English work brief. Give one or two sentences each for progress and findings, and one sentence per action.',
    selection: JSON.stringify({ records })
  }
  // IDs are only used locally to invalidate the cached links, never in model input.
  const key = JSON.stringify([request, rows.map(row => [row.key, row.target.reportId, row.target.receiptId])])
  return { key, request, rows }
}

// A finished run can still contain an unresolved decision. Require a literal
// excerpt from its output or latest reply before surfacing it as a new action.
function supportedAction (row: BriefRow, quote: unknown) {
  if (needsAttention(row)) return true
  if (row.phase !== 'completed' && row.phase !== 'unread') return false
  const phrase = plainText(quote, 120)
  return phrase.length >= 4 && [row.result, row.turns?.at(-1)?.assistant]
    .some(text => text?.replace(/\s+/g, ' ').includes(phrase))
}

export function readBrief (answer: string, rows: BriefRow[]): WorkBrief {
  const data = JSON.parse(answer.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
  const recent = plainText(data?.recent, 420)
  const conclusions = rows.some(row => row.result || row.turns?.length) ? plainText(data?.conclusions, 420) : ''
  if (!recent || !Array.isArray(data.actions)) throw new Error('Invalid activity summary')
  const actions: WorkBrief['actions'] = []
  for (const item of data.actions) {
    const row = Number.isInteger(item?.number) && rows[item.number - 1]
    const text = plainText(item?.text, 180)
    if (!row || !supportedAction(row, item.quote) || !text || actions.some(action => action.row.key === row.key)) continue
    actions.push({ row, text })
    if (actions.length === 3) break
  }
  for (const row of rows) {
    if (needsAttention(row) && !actions.some(action => action.row.key === row.key)) actions.push({ row, text: '' })
  }
  // Keep confirmed work ahead of decisions inferred from the text.
  actions.sort((a, b) => Number(needsAttention(b.row)) - Number(needsAttention(a.row)))
  return { recent, conclusions, actions: actions.slice(0, 3) }
}
