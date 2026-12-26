import { onScopeDispose, reactive, ref, shallowReactive } from 'vue'
import type { AIExecutionAuthMode } from '../../src/shared/conversation-metadata.js'
import type { SubagentProgress, TeamTurn } from '../../src/shared/subagents.js'
import {
  attemptsAt, executorName, requestedDemoCount, teamCounts, teamTurn, type TeamAPI, type TeamInboxItem, type TeamPage, type TeamRecord
} from '../../src/shared/team.js'
import { applySubagentUpdate } from '../../src/renderer/components/chat/subagent-progress'
import type { ChatMessage, ToolRun } from '../../src/renderer/components/chat/types'

export const examples = [
  ['计算 1 到 100 的和', '5050'], ['计算前 20 个平方数的和', '2870'],
  ['计算 12 的阶乘', '479001600'], ['统计 100 以内的素数', '25']
]
export const invitation = '演示控制4个claudecode并发的演示'

/** Offline only. Publish a second root on the same conversation and event
 * channel as the first one. The real reader decides whether to follow it. */
export function invitationPreview (api: TeamAPI, messages: ChatMessage[], notify: (root: string) => void) {
  const history: TeamPage[] = []
  const transcript = shallowReactive(messages)
  const running = ref(false)
  const pendingCount = ref(0)
  const pending = ref<{ requestId: string; purpose: 'team_package'; title: string; detail: string }>()
  const original = { ...api }
  const summary = (page: TeamPage): TeamInboxItem => {
    const { rootId, label, status, lastOrder, updatedAt } = page.run
    const counts = teamCounts(attemptsAt(page.records))
    return { rootId, label, status, lastOrder, updatedAt, conversationId: 'c1', project: 'WorldBase',
      members: counts.people - 1, running: counts.busy + counts.reviewing, queued: counts.queued, attention: counts.attention,
      staged: 0, pending: counts.attention > 0, backgroundReport: false }
  }
  api.active = async () => running.value ? [summary(history[0])] : []
  api.inbox = async () => [...history.map(summary), ...(await original.inbox()).filter(item => item.conversationId === 'c1')
    .map(item => ({ ...item, pending: false, running: 0, members: examples.length }))]
  api.list = async id => [...history.map(page => ({ ...page.run })), ...await original.list(id)]
  api.read = async req => {
    const page = history.find(p => p.run.rootId === req.rootId)
    return page ? { ...page, run: { ...page.run }, records: page.records.filter(r => r.order > (req.after ?? 0)) } : original.read(req)
  }

  let answer = (_id: string, _ok: boolean) => {}
  let tick = () => {}
  let stop = (_taskId?: string) => false
  let mode: AIExecutionAuthMode = 'auto'
  let timer: number | undefined
  onScopeDispose(() => window.clearInterval(timer))

  function send (draft: string, selection: TeamTurn | undefined, auth: AIExecutionAuthMode) {
    if (running.value || !draft.trim()) return false
    const turn = teamTurn({ mode: 'auto', maxParallel: 4 }, selection, draft, true)
    if (turn.mode === 'off') {
      transcript.push({ id: 'disabled-' + Date.now(), role: 'assistant', content: '本轮协作已关闭，未派出任务。' })
      return true
    }
    mode = auth
    const kinds = turn.executors.map(e => e.kind)
    const requested = requestedDemoCount(draft, kinds) ?? examples.length
    if (requested > 512) {
      transcript.push({ id: 'limit-' + Date.now(), role: 'assistant', content: '此离线页面最多演示 512 项任务。' })
      return true
    }
    const exercises = Array.from({ length: requested }, (_, i) =>
      examples[i] ?? ['计算 1 到 ' + (i + 1) + ' 的和', String((i + 1) * (i + 2) / 2)])
    const rootId = 'preview-invite-' + (history.length + 1)
    const now = Date.now()
    const page: TeamPage = {
      run: { rootId, label: draft, createdAt: now, updatedAt: now, lastOrder: 0, status: 'live',
        maxParallel: turn.maxParallel, mode: 'team', retained: false, sessionId: 'preview-stream' },
      records: [], artifacts: [], more: false
    }
    const tool = reactive<ToolRun>({ id: rootId, name: 'spawn_subagents', status: 'running', progress: [], startedAt: now })
    const note = reactive({ id: rootId + '-note', kind: 'content' as const, content: '' })
    const members = kinds.map(executorName).join('、') || 'WorldBase'
    note.content = '离线演示 · ' + members + ' 分别完成 ' + exercises.length + ' 项计算，最多同时执行 ' + turn.maxParallel + ' 项。'
    transcript.push({ id: rootId + '-q', role: 'user', content: draft }, {
      id: rootId + '-a', role: 'assistant', speakerName: 'WorldBase', content: '',
      blocks: [note, { id: rootId + '-tool', kind: 'tool', toolRun: tool }]
    })
    history.unshift(page)
    running.value = true
    function push (event: Partial<TeamRecord>) {
      const order = ++page.run.lastOrder
      const at = page.run.updatedAt = Date.now()
      page.records.push({ order, at, seq: order, callId: tool.id, ...event })
      if (event.task) applySubagentUpdate(tool, event.task, order, at)
      notify(rootId)
    }
    const tasks = exercises.map(([description, result], i) => {
      const taskId = rootId + ':subagent:1:' + String(i + 1).padStart(32, '0')
      const executor = kinds.length ? kinds[i % kinds.length] : 'worldbase'
      const task: SubagentProgress = {
        taskId, index: i + 1, description, prompt: description + '，只返回数字。', status: 'queued',
        assignment: { id: taskId, executor, attempt: 1, scope: '只做计算，不读写文件', acceptance: '核对结果为 ' + result },
        elapsedMs: 0, toolCount: 0, inputTokens: 0, outputTokens: 0, totalCost: 0
      }
      const update = (patch: Partial<SubagentProgress>) => {
        Object.assign(task, patch)
        push({ task: structuredClone(task) })
      }
      update({})
      return { task, result, update, name: executorName(executor), due: 0, granted: executor === 'worldbase' }
    })
    const grant = (job: typeof tasks[number], action: 'granted' | 'reviewGranted' | 'autoGranted') => {
      job.granted = true
      job.update({ phase: action === 'reviewGranted' ? 'reviewApproved' : 'preparing' })
      push({ owner: job.task.taskId, action, detail: job.name + ' · 只做计算 · 无附带文件' })
    }
    answer = (id, ok) => {
      const job = tasks.find(j => j.task.taskId === id)
      if (!job || pending.value?.requestId !== id) return
      pending.value = undefined
      if (ok) grant(job, 'granted')
      else {
        push({ owner: id, action: 'denied', detail: '本项未授权' })
        job.update({ status: 'handoff', phase: undefined, result: '未发送任务。' })
      }
      tick()
    }
    stop = taskId => {
      if (!running.value || taskId && !tasks.some(job => job.task.taskId === taskId)) return false
      if (!taskId || pending.value?.requestId === taskId) pending.value = undefined
      for (const job of tasks) {
        if (taskId && job.task.taskId !== taskId) continue
        if (job.task.status === 'running' || job.task.status === 'queued') job.update({ status: 'cancelled', phase: undefined })
      }
      tick()
      return true
    }
    tick = () => {
      if (mode !== 'strict') pending.value = undefined
      const time = Date.now()
      const active = (j: typeof tasks[number]) => j.task.status === 'running' || j.task.phase === 'reviewingApproval'
      for (const job of tasks) {
        const { task, update, name } = job
        if (task.status === 'running' && time >= job.due) {
          update({ status: 'completed', result: job.result, tool: undefined, elapsedMs: time - now })
          task.assignment!.review = { decision: 'accept', evidence: '复算一致，结果为 ' + job.result, reviewer: rootId }
          update({})
        }
        if (task.status !== 'queued') continue
        if (!job.granted && mode === 'auto') grant(job, 'autoGranted')
        if (!job.granted && mode === 'strict') {
          if (task.phase !== 'awaitingApproval') {
            update({ phase: 'awaitingApproval' })
            push({ owner: task.taskId, action: 'requested', detail: name })
          }
          pending.value ??= { requestId: task.taskId, purpose: 'team_package', title: '允许交给 ' + name + ' 吗？',
            detail: '离线演示 · ' + task.description + '。只做计算，无附带文件。' }
          continue
        }
        if (!job.granted && task.phase === 'reviewingApproval' && time >= job.due) grant(job, 'reviewGranted')
        if (tasks.filter(active).length >= turn.maxParallel) continue
        if (!job.granted) {
          if (task.phase !== 'reviewingApproval') {
            job.due = time + 1500
            update({ phase: 'reviewingApproval' })
          }
        } else {
          job.due = time + 2400 + ((task.index - 1) % 4 + 1) * 800
          update({ status: 'running', phase: undefined, tool: kinds.length ? 'local_agent' : undefined, toolCount: kinds.length ? 1 : 0 })
        }
      }
      pendingCount.value = tasks.filter(j => j.task.phase === 'awaitingApproval').length
      if (tasks.some(j => j.task.status === 'running' || j.task.status === 'queued')) return
      const count = tasks.filter(j => j.task.status === 'completed').length
      page.run.status = count === tasks.length ? 'completed' : 'partial'
      page.run.sessionId = undefined
      note.content = '离线演示 · ' + members + ' 已核对 ' + count + '/' + tasks.length + ' 项。点击成员查看授权和验收记录。'
      tool.status = 'completed'
      push({ action: 'finished', detail: page.run.status })
      window.clearInterval(timer)
      tick = () => {}
      running.value = false
    }
    timer = window.setInterval(() => tick(), 200)
    tick()
    return true
  }
  return { transcript, running, pending, pendingCount, send, stop: (id?: string) => stop(id), respond: (id: string, ok: boolean) => answer(id, ok),
    changeMode: (next: AIExecutionAuthMode) => { mode = next; tick() } }
}
