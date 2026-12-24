import type { RustEventFrame } from '../../../electron/main-process/rust-harness-client.js'
import { computerActionSummary, computerToolOutcome, isComputerTool } from './computer-use-presentation.js'
import { generatedMediaResult } from './generated-media-result.js'
import { commandForCall, commandResult, resultStats } from './tool-run-details.js'
import { isToolPreviewId } from '../../shared/tool-run-details.js'
import type { StreamEvent } from './types.js'

/**
 * Compact one-line summaries for tool-run rows in the chat transcript.
 *
 * Rust's ToolCall event carries the full tool arguments, but most of them are
 * noise for a title row (full file contents, patch bodies, timeouts), so each
 * tool family picks only its identifying fields. Returns '' when nothing
 * meaningful can be shown — the renderer then falls back to the bare tool
 * name, which also keeps every conversation produced before this field
 * existed unchanged.
 */

const MAX_SUMMARY_CHARS = 72

function argString (args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === 'string' ? value.trim() : ''
}

function clamp (text: string, max: number = MAX_SUMMARY_CHARS): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length === 0) return ''
  if (compact.length <= max) return compact
  return `${compact.slice(0, max - 1).trimEnd()}…`
}

function joinParts (parts: string[]): string {
  return clamp(parts.map(part => part.trim()).filter(Boolean).join(' · '))
}

function filePathSummary (args: Record<string, unknown>): string {
  const path = argString(args, 'file_path')
  const startLine = typeof args.start_line === 'number' ? Math.trunc(args.start_line) : 0
  return path && startLine > 0 ? `${path}:${startLine}` : path
}

/**
 * File-operation tools whose row can open the target file in a workspace tab.
 * Kept to workspace-scoped and local file tools: project tools resolve their
 * paths against a project root the renderer's tab opener does not know.
 */
const FILE_PATH_TOOLS = new Set([
  'read_workspace_file',
  'write_workspace_file',
  'edit_workspace_file',
  'patch_workspace_file',
  'delete_workspace_file',
  'local_read_file',
  'local_write_file'
])

/**
 * Full target path for a file-operation tool run. The summary is
 * display-clamped, so the clickable affordance must carry the raw argument
 * instead of a possibly truncated title.
 */
export function filePathForToolRun (name: string, args: unknown): string {
  if (!FILE_PATH_TOOLS.has(name)) return ''
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ''
  const record = args as Record<string, unknown>
  return argString(record, 'file_path') || argString(record, 'path')
}

function patternSummary (args: Record<string, unknown>, withInclude: boolean): string {
  const parts = [argString(args, 'pattern'), argString(args, 'dir_path')]
  if (withInclude) parts.push(argString(args, 'include_pattern'))
  return joinParts(parts)
}

function interactTarget (args: Record<string, unknown>): string {
  const selector = argString(args, 'selector')
  if (selector) return selector
  const label = argString(args, 'label')
  if (label) return clamp(label, 40)
  const value = argString(args, 'value')
  if (value) return clamp(value, 40)
  return ''
}

export function buildToolRunSummary (name: string, args: unknown): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ''
  const a = args as Record<string, unknown>
  const command = commandForCall(name, a)
  if (command) return clamp(command.text || command.id || '')

  switch (name) {
    case 'view_image': {
      const file = argString(a, 'file_path') || argString(a, 'path')
      if (file && !/^data:/i.test(file)) return clamp(file.split(/[\\/]/).pop() || '')
      if (a.message_id && Number.isSafeInteger(a.image_index ?? 0)) return '#' + (Number(a.image_index ?? 0) + 1)
      return ''
    }
    case 'create_agent':
    case 'create_agent_group':
    case 'create_project':
    case 'create_lightweight_app':
      return clamp(argString(a, 'name'))
    case 'search_tools':
      return clamp(argString(a, 'query') || argString(a, 'task'))
    case 'skill_run':
    case 'run_skill':
      return joinParts([argString(a, 'skill_name') || argString(a, 'name'), argString(a, 'relative_path')])
    case 'install_skill':
      return clamp(argString(a, 'name') || argString(a, 'file_path'))
    case 'mcp_call':
      return joinParts([argString(a, 'server'), argString(a, 'tool')])
    case 'mcp_list_resources':
    case 'mcp_list_prompts':
    case 'mcp_read_resource':
      return clamp(argString(a, 'server_id'))
    case 'mcp_get_prompt':
      return joinParts([argString(a, 'server_id'), argString(a, 'name')])
    case 'manage_todo_list':
    case 'todo_write': {
      const items = name === 'manage_todo_list' ? a.items : a.todos
      if (!Array.isArray(items) || !items.length) return ''
      const done = items.filter(item => typeof item?.status === 'string' && /^(completed?|done|finished)$/.test(item.status.trim()))
      return `${done.length}/${items.length}`
    }
    case 'create_scheduled_task':
      return clamp(argString(a, 'title') || argString(a, 'schedule_kind'))
    case 'start_async_task':
      return joinParts([argString(a, 'task'), argString(a, 'project_id')])
    case 'get_task_status':
      return clamp(argString(a, 'task_id'))
    case 'computer_action':
      return computerActionSummary(a)
    case 'grep_search':
    case 'grep_workspace':
      return patternSummary(a, true)
    case 'glob_search':
    case 'glob_workspace':
      return patternSummary(a, false)
    case 'read_workspace_file':
    case 'read_project_file':
      return clamp(filePathSummary(a))
    case 'edit_workspace_file':
    case 'edit_project_file':
      return joinParts([argString(a, 'file_path'), a.replace_all === true ? 'replace_all' : ''])
    case 'patch_workspace_file':
    case 'patch_project_file': {
      const patchCount = Array.isArray(a.patches) ? a.patches.length : 0
      return joinParts([argString(a, 'file_path'), patchCount > 0 ? `${patchCount} patches` : ''])
    }
    case 'delete_project_file':
    case 'delete_workspace_file':
    case 'write_project_file':
    case 'write_workspace_file':
      return clamp(argString(a, 'file_path'))
    case 'list_project_files':
    case 'list_workspace_files':
      return clamp(argString(a, 'dir_path'))
    case 'write_active_terminal':
      return clamp(argString(a, 'text'))
    case 'web_search':
      return clamp(argString(a, 'query'))
    case 'web_fetch':
      // Keep only the host. Both credentials and access tokens can be in URLs.
      return clamp(URL.parse(argString(a, 'url'))?.host || '')
    case 'open_workspace_tab': {
      const kind = argString(a, 'kind')
      if (kind === 'document') return clamp(argString(a, 'file_path') || argString(a, 'title') || kind)
      if (kind === 'folder') return clamp(argString(a, 'root_path') || kind)
      if (kind === 'project') return clamp(argString(a, 'project_id') || kind)
      if (kind === 'browser') return clamp(URL.parse(argString(a, 'url'))?.host || kind)
      return clamp(kind)
    }
    case 'manage_workspace_tabs':
      return joinParts([argString(a, 'action'), argString(a, 'tab_id') || argString(a, 'kind')])
    case 'fetch_webpage': {
      const urls = Array.isArray(a.urls) ? a.urls.filter((url): url is string => typeof url === 'string') : []
      if (urls.length === 0) return ''
      const first = clamp(urls[0])
      return urls.length > 1 ? `${first} +${urls.length - 1}` : first
    }
    case 'read_current_page': {
      const mode = argString(a, 'mode') || 'interactive'
      const tabId = argString(a, 'tab_id')
      return joinParts([mode, tabId])
    }
    case 'interact_current_page': {
      const action = argString(a, 'action')
      return joinParts([action, interactTarget(a)])
    }
    case 'call_project_api':
      return joinParts([argString(a, 'method'), argString(a, 'path')])
    default:
      // Never fall back to serializing arbitrary arguments (MCP, memory, etc.).
      return ''
  }
}

export function toolRunEventFromFrame (frame: RustEventFrame): Extract<StreamEvent, { type: 'tool_start' | 'tool_end' }> | null {
  if (frame.kind !== 'tool_call' && frame.kind !== 'tool_result') return null
  const name = typeof frame.name === 'string' ? frame.name : 'tool'
  const callId = typeof frame.callId === 'string' ? frame.callId : typeof frame.call_id === 'string' ? frame.call_id : undefined
  if (frame.kind === 'tool_result') {
    const previewId = frame.previewId ?? frame.preview_id
    if (!frame.isError && (name === 'view_image' || name === 'read_current_page') && isToolPreviewId(previewId)) {
      return { type: 'tool_end', name, ...(callId ? { callId } : {}), previewId }
    }
    if (name === 'create_lightweight_app' && !frame.isError) {
      try {
        const receipt = typeof frame.content === 'string' ? JSON.parse(frame.content) : frame.content
        const app = receipt?.app
        if (typeof app?.id === 'string' && typeof app.name === 'string') {
          const { id, name: title, description, format } = app
          return { type: 'tool_end', name, callId, detail: JSON.stringify({ app: { id, name: title, description, format } }) }
        }
      } catch { /* A legacy text receipt still gets a normal completion row. */ }
    }
    if (isComputerTool(name)) {
      return { type: 'tool_end', name, ...(callId ? { callId } : {}), ...computerToolOutcome(frame.content, frame.isError === true) }
    }
    const receipt = generatedMediaResult(name, frame.content, frame.isError === true)
    if (receipt) return { type: 'tool_end', name, ...(callId ? { callId } : {}), ...receipt }
    const result = commandResult(name, frame.content, frame.isError === true)
    if (result) return { type: 'tool_end', name, ...(callId ? { callId } : {}), ...result }
    const stats = !frame.isError && resultStats(name, frame.content)
    if (stats) return { type: 'tool_end', name, ...(callId ? { callId } : {}), stats }
    const error = frame.isError === true ? (typeof frame.content === 'string' ? frame.content : 'tool failed') : undefined
    return { type: 'tool_end', name, ...(callId ? { callId } : {}), ...(error !== undefined ? { error } : {}) }
  }
  const command = commandForCall(name, frame.args)
  const summary = command ? clamp(command.text || command.id || '') : buildToolRunSummary(name, frame.args)
  const filePath = filePathForToolRun(name, frame.args)
  return {
    type: 'tool_start',
    name,
    ...(callId ? { callId } : {}),
    ...(summary ? { summary } : {}),
    ...(command ? { command } : {}),
    ...(filePath ? { filePath } : {})
  }
}
