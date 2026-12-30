import type { MessageSchema } from '../../../locales/schema'
import { commandStatusTools, commandTools, type ToolResultStats } from '../../../shared/tool-run-details.js'
import { getToolRunDisplayName } from './message-utils'
import type { ToolRun } from './types'

export type ToolCategory = 'read' | 'search' | 'edit' | 'run' | 'web' | 'other'
export interface ToolDescription {
  action: string
  target: string
  category: ToolCategory
}

type Translate = (key: string, values?: Record<string, unknown>) => string
type ChatUi = MessageSchema['chatUi']
type ActionKey = Extract<keyof ChatUi, `toolVerb${string}`> | `toolActions.${keyof ChatUi['toolActions']}` | `botActions.${keyof ChatUi['botActions']}`

// Keep the action and its summary category together, including aliases used by
// the project, workspace and local CLI tools. Only known keys reach vue-i18n.
const actions = new Map<string, { category: ToolCategory; key: ActionKey }>()
function register (category: ToolCategory, key: ActionKey, ...names: string[]): void {
  for (const name of names) actions.set(name, { category, key })
}

register('read', 'toolVerbRead', 'read_project_file', 'read_workspace_file', 'local_read_file', 'read_file', 'read')
register('read', 'toolActions.viewImage', 'view_image')
register('read', 'toolActions.listFiles', 'list_project_files', 'list_workspace_files', 'list_dir')
register('search', 'toolVerbSearch', 'grep_search', 'grep_workspace', 'grep')
register('search', 'toolActions.findFiles', 'glob_search', 'glob_workspace', 'glob')
register('edit', 'toolVerbEdit', 'edit_project_file', 'edit_workspace_file', 'edit_file', 'edit', 'file_change',
  'patch_project_file', 'patch_workspace_file', 'patch_file', 'apply_patch')
register('edit', 'toolVerbWrite', 'write_project_file', 'write_workspace_file', 'local_write_file', 'write_file', 'write')
register('edit', 'toolActions.deleteFile', 'delete_project_file', 'delete_workspace_file', 'delete_file')
register('run', 'toolActions.runCommand', ...commandTools)
register('run', 'toolActions.commandStatus', ...commandStatusTools)
register('other', 'toolActions.readTerminal', 'read_active_terminal')
register('other', 'toolActions.writeTerminal', 'write_active_terminal')
register('other', 'toolActions.manageLauncher', 'manage_launcher')
register('other', 'toolActions.manageImageLibrary', 'manage_image_library')
register('other', 'toolActions.manageCanvas', 'manage_canvas')
register('other', 'toolActions.manageConversations', 'manage_conversations')
register('other', 'toolActions.manageAppSettings', 'manage_app_settings')
register('other', 'toolActions.manageScheduledTasks', 'manage_scheduled_tasks')
register('other', 'toolActions.manageLongTermGoals', 'manage_long_term_goals')
register('other', 'toolActions.managePlugins', 'manage_plugins')
register('other', 'toolActions.requestCapability', 'long_term_goal_request_capability')
register('other', 'toolActions.acceptanceChecks', 'long_term_goal_run_acceptance_checks')
register('other', 'toolActions.sendHandoff', 'send_bot_handoff')
register('other', 'toolActions.listHandoffs', 'list_bot_handoffs')
register('other', 'toolActions.selectMode', 'select_work_mode')
register('other', 'toolActions.updateTodo', 'manage_todo_list', 'todo_write', 'todowrite')
register('other', 'toolActions.readTodo', 'todo_read', 'todoread')
register('other', 'toolActions.findTools', 'search_tools')
register('other', 'toolActions.askUser', 'ask_user')
register('other', 'toolActions.readMemory', 'memory_search')
register('other', 'toolActions.addMemory', 'memory_add')
register('other', 'toolActions.deleteMemory', 'memory_delete')
register('other', 'toolActions.recall', 'recall_context')
register('search', 'toolActions.searchConversations', 'search_conversations')
register('other', 'toolActions.searchTranscript', 'search_transcript')
register('other', 'toolActions.readTranscript', 'read_transcript_range')
register('other', 'toolActions.listSkills', 'skill_list')
register('other', 'toolActions.runSkill', 'skill_run', 'run_skill')
register('other', 'toolActions.installSkill', 'install_skill')
register('other', 'toolActions.startTask', 'start_async_task')
register('other', 'toolActions.taskStatus', 'get_task_status')
register('other', 'toolActions.schedule', 'create_scheduled_task', 'schedule_create')
register('other', 'toolActions.listSchedules', 'list_scheduled_tasks', 'schedule_list')
register('other', 'toolActions.deleteSchedule', 'schedule_delete')
register('other', 'toolActions.createProject', 'create_project')
register('other', 'toolActions.listProjects', 'project_list', 'list_projects')
register('other', 'toolActions.projectStatus', 'get_project_status')
register('other', 'toolActions.projectLogs', 'get_project_logs')
register('other', 'toolActions.startProject', 'start_project_server', 'project_dev_start')
register('other', 'toolActions.stopProject', 'project_dev_stop')
register('other', 'toolActions.restartProject', 'restart_project_server', 'project_dev_restart')
register('other', 'toolActions.rebuild', 'rebuild_project')
register('other', 'toolActions.finalize', 'finalize_project')
register('other', 'toolActions.upgrade', 'upgrade_project')
register('other', 'toolActions.clearBuildFlag', 'clear_project_build_flag')
register('other', 'toolActions.callApi', 'call_project_api')
register('other', 'toolActions.queryDatabase', 'query_project_database')
register('other', 'toolActions.analyzeData', 'analyze_project_data')
register('other', 'toolActions.createApp', 'create_lightweight_app')
register('read', 'toolActions.readApp', 'read_lightweight_app')
register('search', 'toolActions.inspectCode', 'coding_project', 'coding_lsp')
register('edit', 'toolActions.editCode', 'coding_edit', 'coding_apply')
register('other', 'toolActions.diagnose', 'coding_diagnose')
register('other', 'toolActions.fixDependencies', 'coding_fix_dependencies')
register('other', 'toolActions.verify', 'coding_verify')
register('read', 'toolActions.readDocument', 'read_document', 'doc_parse')
register('read', 'toolActions.listDocuments', 'list_documents')
register('edit', 'toolActions.writeDocument', 'doc_write', 'doc_draft')
register('other', 'toolActions.generateImage', 'generate_image')
register('other', 'toolActions.generateVideo', 'generate_video')
register('other', 'toolActions.generateAudio', 'generate_audio')
register('other', 'toolActions.editImage', 'edit_image')
register('other', 'toolActions.createAgent', 'create_agent')
register('other', 'toolActions.createGroup', 'create_agent_group')
register('other', 'toolActions.listAgents', 'list_agent_workspace_catalog')
register('other', 'toolActions.inviteAgent', 'invite_local_agent')
register('other', 'toolActions.handoffRoom', 'handoff_room_task')
register('other', 'toolActions.compactMemory', 'long_term_goal_apply_memory_compaction')
register('other', 'toolActions.messageAgent', 'message_agent')
register('other', 'toolActions.readRoom', 'read_room_messages')
register('other', 'toolActions.reply', 'reply_to_user')
register('other', 'toolActions.readBoard', 'read_board')
register('other', 'toolActions.updateBoard', 'update_board')
register('other', 'toolActions.mcpCall', 'mcp_call')
register('other', 'toolActions.mcpServers', 'mcp_list_servers')
register('other', 'toolActions.installMcp', 'install_mcp_server')
register('other', 'toolActions.listResources', 'mcp_list_resources')
register('other', 'toolActions.readResource', 'mcp_read_resource')
register('other', 'toolActions.listPrompts', 'mcp_list_prompts')
register('other', 'toolActions.getPrompt', 'mcp_get_prompt')
register('web', 'botActions.web_search', 'web_search', 'websearch')
register('web', 'botActions.web_fetch', 'web_fetch', 'fetch_webpage', 'webfetch')
register('web', 'botActions.read_current_page', 'read_current_page')
register('web', 'botActions.interact_current_page', 'interact_current_page')
register('web', 'botActions.fill_current_page_form', 'fill_current_page_form')
register('web', 'botActions.save_current_page_as_document', 'save_current_page_as_document')
for (const name of [
  'discover_local_agents', 'run_local_agent', 'spawn_subagents', 'open_workspace_tab', 'manage_workspace_tabs',
  'open_project_app', 'long_term_goal_get_context', 'long_term_goal_update_schedule',
  'long_term_goal_record_run_result', 'long_term_goal_propose_update', 'finish_task'
] as const) register('other', `botActions.${name}`, name)

export function getToolCategory (name: string): ToolCategory {
  const key = name.trim().toLowerCase()
  return key.startsWith('app__') ? 'run' : actions.get(key)?.category ?? 'other'
}

export function toolRunStatus (run: ToolRun) {
  const state = run.command?.state
  // Older snapshots settled stopped calls as completed, with a final progress marker.
  if (state === 'cancelled' || (run.status === 'completed' && ['Stopped', '已停止'].includes(run.progress?.at(-1)?.stage || ''))) return 'neutral'
  if (state === 'failed' || state === 'timed_out') return 'failed'
  // A successful lookup can report a failed task. Only classify failures of
  // the operation itself, never failures of a task being inspected.
  if ((run.name === 'coding_verify' || run.name === 'mcp_call' || run.name.startsWith('mcp__')) &&
      run.output?.some(fact => fact.key === 'state' && fact.value === 'failed')) return 'failed'
  return run.status
}

export function describeResult (stats: ToolResultStats | undefined, t: Translate): string {
  if (!stats) return ''
  const description = stats.kind === 'lines'
    ? stats.end ? t('chatUi.toolResult.lines', { start: stats.start, end: stats.end }) : t('chatUi.lineCount', { count: 0 })
    : t('chatUi.toolResult.' + stats.kind, { count: stats.count })
  return stats.truncated ? description + ' · ' + t('chatUi.contentTruncated') : description
}

function readableName (name: string): string {
  // Canvas and third-party tools may already supply a localized display label.
  if (!/^[a-z0-9]+(?:_[a-z0-9]+)+$/i.test(name)) return name
  return name[0].toUpperCase() + name.slice(1).replaceAll('_', ' ')
}

export function describeTool (run: ToolRun, t: Translate): ToolDescription {
  const name = run.name.trim()
  const key = name.toLowerCase()
  const known = actions.get(key)
  const path = run.filePath?.trim() || ''
  let target = run.summary?.trim() || path
  if (run.command?.text) {
    const preview = run.command.text.replace(/\s+/g, ' ').trim()
    target = preview.length > 120 ? preview.slice(0, 119) + '…' : preview
  } else if (run.command?.id) target = run.command.id
  if (path && target.endsWith('…') && path.startsWith(target.slice(0, -1))) target = path

  if (key === 'interact_current_page' || key === 'read_current_page' || key === 'manage_workspace_tabs') {
    target = target.replace(/^(click|hover|focus|input|fill|select|batch_input|extract|evaluate|press_key|scroll|wait|navigate|interactive|article|diagnostics|text|list|activate|close)(?= · |$)/,
      operation => t('chatUi.toolTrace.operation.' + operation))
  } else if (key === 'select_work_mode' && ['coding', 'chat', 'document'].includes(target)) {
    target = t('chatUi.toolTrace.' + target)
  } else if (key === 'memory_add' && ['user', 'agent', 'project'].includes(target)) {
    target = t('chatUi.toolTrace.' + target + 'Memory')
  } else if (known?.key === 'toolActions.listFiles' && target === '.') {
    target = t('chatUi.toolTrace.root')
  }

  if (key === 'read_current_page' && (run.previewId || /^screenshot(?: · |$)/.test(target))) {
    return { action: t('chatUi.screenshot'), target: target.replace(/^screenshot(?: · )?/, ''), category: 'web' }
  }

  if (name === 'computer_observe' || name === 'computer_action') {
    // An action can succeed while its follow-up screenshot fails. Keep the
    // host's outcome alongside the input so that warning remains visible.
    const last = run.progress?.at(-1)
    if (run.status !== 'running' && last?.stage !== 'permission') target = [target, last?.detail].filter(Boolean).join(' · ')
    return { action: getToolRunDisplayName(name, t), target, category: 'other' }
  }

  if (name.startsWith('app__')) {
    return { action: getToolRunDisplayName(name, t), target, category: 'run' }
  }
  if (!known) {
    const parts = name.startsWith('mcp__') ? getToolRunDisplayName(name).split(' · ') : [name]
    const action = readableName(parts.pop() || '') || t('mainDialog.groupProgressToolStart')
    return { action, target: [...parts.map(readableName), target].filter(Boolean).join(' · '), category: 'other' }
  }

  // Translate only the host summary suffix, never matching text in a command.
  if (key.startsWith('patch_')) {
    target = target.replace(/ · (\d+) patch(?:es)?$/, (_, count) => ` · ${t('chatUi.toolPatchCount', { count: Number(count) })}`)
  } else if (key.startsWith('edit_')) {
    target = target.replace(/ · replace_all$/, () => ` · ${t('chatUi.toolReplaceAll')}`)
  }
  return { action: t(`chatUi.${known.key}`), target, category: known.category }
}
