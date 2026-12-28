import { computed, provide, reactive, ref, shallowRef, toRaw, watch, type InjectionKey } from 'vue'
import { useTeamArchive } from './team-archive'
import { subagentActive, subagentRoot, type SubagentTask } from '../../../shared/subagents.js'
import { orderedSubagents, summarizeSubagents } from '../chat/subagent-progress'
import type { ChatMessage, ToolRun } from '../chat/types'
import type { WorkspaceTabInstance } from './tab-registry'
import { ensureWorkspaceTab, removeWorkspaceTab, workspaceStore } from './workspace-store'

export interface SubagentSource {
  id: string
  label?: string
  messages: ChatMessage[]
  sessionId?: string
}

export interface WorkspaceTask {
  task: SubagentTask
  owner: string
  sourceLabel?: string
  turnKey: string
  batchKey: string
  key: string
  parentKey?: string
  sessionId?: string
  parentName?: string
}

export type WorkspaceTaskSummary = ReturnType<typeof summarizeSubagents>
type DraftAction = 'quote' | 'retry'

// Read only the current conversation and its open side chats. In particular,
// do not read message.content here: streamed prose never changes this index.
export function subagentRuns (sources: SubagentSource[]) {
  const runs: { source: SubagentSource; run: ToolRun; turnKey: string; sessionId?: string }[] = []
  for (const source of sources) {
    for (let i = source.messages.length - 1; i >= 0; i--) {
      const message = source.messages[i]
      if (message.role !== 'assistant') continue
      const tools = message.blocks?.length
        ? message.blocks.flatMap(block => block.kind === 'tool' ? [block.toolRun] : [])
        : message.toolRuns ?? []
      for (let j = tools.length - 1; j >= 0; j--) {
        const run = tools[j]
        if (run.name !== 'spawn_subagents' || !run.subagents?.length) continue
        runs.push({
          source, run, turnKey: JSON.stringify([source.id, message.id ?? i]),
          sessionId: i === source.messages.length - 1 && (run.status === 'running' || run.subagents.some(t => t.assignment && subagentActive(t.status))) ? source.sessionId : undefined
        })
      }
    }
  }
  return runs.sort((a, b) => (b.run.startedAt ?? 0) - (a.run.startedAt ?? 0))
}

export function workspaceTasks (runs: ReturnType<typeof subagentRuns>): WorkspaceTask[] {
  return runs.flatMap(({ source, run, turnKey, sessionId }) => {
    const batchKey = JSON.stringify([turnKey, run.id])
    const tasks = orderedSubagents(run.subagents ?? [])
    const names = new Map(tasks.map(task => [task.taskId, task.description]))
    return tasks.map((task): WorkspaceTask => ({
      // Restored partial turns have no live session. Don't attach them to a
      // newer turn or let an old timer run indefinitely after a restart.
      task: !sessionId && subagentActive(task.status)
        ? { ...task, status: 'cancelled', tool: undefined, phase: undefined, ...(task.assignment ? { interrupted: true } : {}) }
        : task,
      owner: source.id, sourceLabel: source.label, sessionId, turnKey, batchKey,
      key: batchKey + task.taskId,
      parentKey: task.parentTaskId ? batchKey + task.parentTaskId : undefined,
      parentName: task.parentTaskId ? names.get(task.parentTaskId) : undefined
    }))
  })
}

export function taskSummary (items: WorkspaceTask[]): WorkspaceTaskSummary | undefined {
  if (!items.length) return
  // Keep the denominator stable when parallel calls in one turn finish at
  // different times. Older turns are still inspectable in the completed list.
  const liveTurns = new Set(items.filter(item => subagentActive(item.task.status)).map(item => item.turnKey))
  if (!liveTurns.size) liveTurns.add(items[0].turnKey)
  return summarizeSubagents(items.filter(item => liveTurns.has(item.turnKey)).map(item => item.task))
}

// The split panel unmounts when hidden. Retain only its reading position
// and unfinished actions for as long as the conversation owns this tab.
// Never persist drafts to history or keep markdown/DOM trees alive.
export interface ThreadState {
  draft: string
  editing: 'steer' | 'stop' | undefined
  pending: { seq: number; text: string } | undefined
  busy: boolean
  stopping: boolean
  error: string
}

export type TeamTab = 'roster' | 'office' | 'timeline' | 'deliveries'
export interface TeamFocus { taskId?: string; keyboard: boolean; page?: TeamTab }

export function newReaderState () {
  return reactive({
    team: { root: '', batchAnchor: '', selected: '', page: 'roster' as TeamTab, through: Infinity, legacy: false, compact: undefined as boolean | undefined },
    selectedId: '', query: '', attentionOnly: false, limit: 24, listTop: 0,
    visit: [] as string[], positions: new Map<string, number>(), threads: new Map<string, ThreadState>()
  })
}
const readers = new WeakMap<WorkspaceTabInstance, ReturnType<typeof newReaderState>>()

export function subagentReader (tab: WorkspaceTabInstance) {
  const key = toRaw(tab)
  let state = readers.get(key)
  if (!state) {
    state = newReaderState()
    readers.set(key, state)
  }
  return state
}

export function provideSubagentWorkspace (
  sources: () => SubagentSource[],
  placeDraft: (owner: string, action: DraftAction, text: string) => void,
  visible: () => boolean,
  sharedArchive?: ReturnType<typeof useTeamArchive>,
  openBotDraft?: (text: string) => Promise<boolean | 'demo'>
) {
  const archive = sharedArchive ?? useTeamArchive(() => sources().find(source => !source.label)?.id)
  const runs = computed(() => subagentRuns(sources()))
  const items = computed(() => workspaceTasks(runs.value))
  // While the journal is open the tab must describe that run, including
  // a point-in-time replay, even if the chat snapshot predates a reload.
  const displayed = shallowRef<{ tasks: SubagentTask[]; replay: boolean }>()
  const summary = computed(() => {
    if (displayed.value) {
      const { tasks, replay } = displayed.value
      if (!tasks.length) return
      const status = summarizeSubagents(tasks)
      return replay ? { ...status, active: 0 } : status
    }
    const ended = new Map(archive.runs.value.filter(run => run.status !== 'live').map(run => [run.rootId, run.status]))
    return taskSummary(items.value.map(item => {
      const status = ended.get(subagentRoot(item.task.taskId) ?? '')
      if (!status || !subagentActive(item.task.status)) return item
      return { ...item, task: { ...item.task, status: 'cancelled' as const, phase: undefined, tool: undefined, interrupted: status !== 'stopped' } }
    }))
  })
  // Only show a separate header shortcut when the tab is out of sight.
  const tabInView = ref(false)
  const focusRequest = ref<(TeamFocus & { nonce: number }) | null>(null)
  function focusTask (taskId?: string, keyboard = false, page?: TeamTab) {
    focusRequest.value = { taskId, keyboard, page, nonce: (focusRequest.value?.nonce ?? 0) + 1 }
  }
  const entryVisible = computed(() => visible() && (tabInView.value || workspaceStore.tabs.value.some(tab =>
    tab.id === workspaceStore.activeTabId.value && tab.kind === 'subagents')))

  // Leave other workspace tabs and the split width alone. In a closed
  // workspace, creating a task must never open or resize the window.
  watch([visible, () => items.value[0]?.batchKey ?? archive.runs.value[0]?.rootId, archive.loading], ([open, run, loading]) => {
    if (!open) return
    const tab = workspaceStore.tabs.value.find(tab => tab.kind === 'subagents')
    if (!run && tab && !loading) removeWorkspaceTab(tab.id)
    if (!run || tab) return
    ensureWorkspaceTab('subagents', undefined, { background: true })
  }, { immediate: true })

  function draft (owner: string, action: DraftAction, text: string) {
    if (sources().some(source => source.id === owner)) placeDraft(owner, action, text)
  }
  const workspace = { archive, items, summary, displayed, tabInView, entryVisible, focusRequest, focusTask, draft, openBotDraft }
  provide(subagentWorkspaceKey, workspace)
  return workspace
}

export const subagentWorkspaceKey: InjectionKey<ReturnType<typeof provideSubagentWorkspace>> = Symbol('subagentWorkspace')
