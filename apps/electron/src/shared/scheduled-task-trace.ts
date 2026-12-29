import { applyToolDetails, type ToolRunDetails } from './tool-run-details.js'

export type TaskToolDetails = Omit<ToolRunDetails, 'previewId'> & {
  summary?: string
  filePath?: string
}

const taskToolFailures = [
  'unsupportedQuery', 'notFound', 'denied', 'outsideWorkspace', 'protectedPath', 'workspaceChanged', 'unknownTool'
] as const

export function taskToolFailureCode (value: unknown) {
  return taskToolFailures.find(code => code === value)
}

export interface ScheduledTaskProgressEntry {
  at: string
  stage: string
  detail?: string
  kind?: 'progress' | 'thinking' | 'tool_start' | 'tool_end' | 'todo' | 'file' | 'web'
  toolName?: string
  toolFailed?: boolean
  failureCode?: typeof taskToolFailures[number]
  tool?: TaskToolDetails
}

export type ScheduledTaskTraceStep = Pick<ScheduledTaskProgressEntry, 'at' | 'stage' | 'detail' | 'kind'>

export interface ScheduledTaskTraceTool extends TaskToolDetails {
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  startedAt: string
  endedAt?: string
  steps: ScheduledTaskTraceStep[]
}

export type ScheduledTaskTraceItem =
  | { kind: 'stage'; step: ScheduledTaskTraceStep }
  | { kind: 'tool'; tool: ScheduledTaskTraceTool }
  | { kind: 'thinking'; at?: string }

export function traceToolRun (tool: ScheduledTaskTraceTool, id = tool.id) {
  const { steps, startedAt, endedAt, ...details } = tool
  return {
    ...details, id, startedAt: Date.parse(startedAt),
    ...(endedAt ? { endedAt: Date.parse(endedAt) } : {}),
    progress: steps.map(({ stage, detail }) => ({ stage, detail }))
  }
}

// Both the Bot history and the scheduled-task panel replay this same log.
// Modern calls have IDs. Legacy calls can only be paired by tool name.
export function buildScheduledTaskTrace (
  progress: ScheduledTaskProgressEntry[] = [],
  reportStatus: 'running' | 'retrying' | 'completed' | 'failed' = 'completed',
  hasThinking = false,
  unfinishedStatus?: 'failed' | 'completed'
) {
  const tools: ScheduledTaskTraceTool[] = []
  const running: ScheduledTaskTraceTool[] = []
  const items: ScheduledTaskTraceItem[] = []
  let thinkingAt: string | undefined
  let stepCount = 0

  function start (entry: ScheduledTaskProgressEntry) {
    const tool: ScheduledTaskTraceTool = {
      id: 'tool_' + (tools.length + 1),
      name: entry.toolName?.trim() || entry.detail?.trim() || entry.stage,
      status: 'running',
      startedAt: entry.at,
      steps: []
    }
    tools.push(tool)
    items.push({ kind: 'tool', tool })
    return tool
  }

  for (const entry of progress) {
    const { at, stage, kind, detail, toolName, tool: fields } = entry
    if (kind === 'thinking') {
      thinkingAt ||= at
      continue
    }
    if (kind === 'tool_start') {
      const tool = start(entry)
      if (fields) applyToolDetails(tool, fields, tools)
      running.push(tool)
      continue
    }
    if (kind === 'tool_end') {
      const index = fields?.callId
        ? running.findIndex(tool => tool.callId === fields.callId)
        : toolName ? running.findIndex(tool => tool.name === toolName) : running.length - 1
      // An isolated receipt must never complete an unrelated live call.
      if (index < 0 && !toolName) continue
      const tool = index < 0 ? start(entry) : running.splice(index, 1)[0]
      if (fields) applyToolDetails(tool, fields, tools)
      tool.status = entry.toolFailed ? 'failed' : 'completed'
      tool.endedAt = at
      if (detail && detail !== tool.name) {
        tool.steps.push({ at, stage, detail, kind })
      }
      continue
    }

    const step = { at, stage, detail, kind }
    stepCount++
    const active = toolName ? running.slice().reverse().find(tool => tool.name === toolName) : running.at(-1)
    if (active) active.steps.push(step)
    else items.push({ kind: 'stage', step })
  }

  if (hasThinking) items.unshift({ kind: 'thinking', at: thinkingAt || progress[0]?.at })
  if (reportStatus === 'completed' || reportStatus === 'failed') {
    for (const tool of running) {
      tool.status = unfinishedStatus ?? reportStatus
      tool.endedAt = progress.at(-1)?.at
    }
  }
  return { items, tools, stepCount }
}
