import { computerActionSummary } from './computer-use-presentation.js'
import { commandForCall } from './tool-run-details.js'
import { characters, compact, count, host, integer, preview, record, text, type Fields, type InputPreview } from './tool-run-fields.js'
import { fileInput } from './tool-run-input-files.js'

function pageInteraction (a: Fields): InputPreview {
  // Never copy typed text, selected values, scripts or form payloads.
  const key = a.action === 'press_key' && typeof a.key === 'string' &&
    /^(?:Enter|Tab|Escape|Backspace|Delete|Arrow(?:Left|Right|Down|Up)|Home|End|PageUp|PageDown)$/.test(a.key) ? a.key : ''
  const selector = typeof a.selector === 'string' && !/\[\s*value\b/i.test(a.selector) ? a.selector : ''
  const target = a.action === 'navigate' ? host(a.url) : a.ref || selector || a.label || a.name
  const width = integer(a.width)
  const height = integer(a.height)
  const viewport = width && height ? width + ' × ' + height : ''
  return preview([a.action, target || viewport, key], {
    scope: a.tab_id, fields: count(a.fields), items: count(a.actions), mode: a.color_scheme || a.media
  })
}

function mediaInput (a: Fields): InputPreview {
  const format = [a.size || a.resolution, a.aspect_ratio || a.ratio, a.output_format].map(text).filter(Boolean).join(' · ')
  return preview([a.title || a.model || format || a.voice], {
    format, model: a.model, items: count(a.tasks) ?? integer(a.n), characters: characters(a.prompt)
  })
}

/**
 * Keep each tool's display fields beside its target. The short summary also
 * goes into transcript search. Additional input facts stay on the local row.
 * Neither channel should contain the tool payload.
 */
export function toolRunInput (name: string, args: unknown): InputPreview {
  const a = record(args)
  if (!a) return {}
  const command = commandForCall(name, a)
  if (command) {
    const summary = compact(command.text || command.id || '')
    return { command, ...(summary ? { summary } : {}) }
  }
  const file = fileInput(name, a)
  if (file) return file
  const project = a.project_id || a.project

  switch (name) {
    case 'select_work_mode':
      return preview([a.mode])
    case 'create_agent':
      return preview([a.name], { model: a.model_id })
    case 'create_agent_group':
      return preview([a.name], { agent: a.coordinator_agent_id, items: count(a.member_agent_ids) })
    case 'create_project':
      return preview([a.name], { mode: a.type, files: Object.keys(record(a.files) ?? {}).length || undefined })
    case 'create_lightweight_app':
      return preview([a.name], { format: a.tsx ? 'tsx' : a.html ? 'html' : '', tools: count(a.actions) })
    case 'read_lightweight_app':
    case 'schedule_delete':
    case 'memory_delete':
      return preview([a.id])
    case 'search_tools':
      return preview([a.query || a.task], { scope: a.appId || a.app_id, filter: a.source, limit: integer(a.maxResults) })
    case 'skill_run':
    case 'run_skill':
      return preview([a.skill_name || a.name, a.relative_path])
    case 'install_skill':
      return preview([a.name || a.file_path])
    case 'manage_canvas':
      return preview([a.action], { scope: a.projectId, items: count(a.nodes) })
    case 'manage_launcher':
    case 'manage_image_library':
    case 'manage_app_settings':
    case 'manage_scheduled_tasks':
    case 'manage_long_term_goals':
    case 'manage_conversations':
      return preview([a.action], { scope: a.conversationId || a.goalId || a.taskId || a.projectId, characters: characters(a.message || a.prompt || a.objective) })
    case 'manage_plugins':
      return preview([a.action, a.id], { mode: a.mode, model: a.model })
    case 'mcp_call':
      return preview([a.server, a.tool])
    case 'mcp_list_resources':
    case 'mcp_list_prompts':
    case 'mcp_read_resource':
      return preview([a.server_id])
    case 'mcp_get_prompt':
      return preview([a.server_id, a.name])
    case 'install_mcp_server':
      return preview([a.name || a.server_id], { mode: a.transport, host: host(a.url) })
    case 'manage_todo_list':
    case 'todo_write': {
      const items = name === 'manage_todo_list' ? a.items : a.todos
      if (!Array.isArray(items)) return {}
      const done = items.filter(item => typeof item?.status === 'string' && /^(completed?|done|finished)$/.test(item.status.trim()))
      return preview([done.length + '/' + items.length])
    }
    case 'schedule_create':
    case 'create_scheduled_task':
      return preview([a.title || a.name || a.schedule_kind], { mode: a.schedule_kind, range: a.run_at || a.time_of_day || a.cron })
    case 'start_async_task':
      return preview([a.task, project])
    case 'get_task_status':
      return preview([a.task_id])
    case 'invite_local_agent':
      return preview([a.role || a.agentId], { agent: a.agentId, characters: characters(a.task) })
    case 'handoff_room_task':
    case 'run_local_agent':
      return preview([a.agentId], { characters: characters(a.task) })
    case 'spawn_subagents': {
      const tasks = Array.isArray(a.tasks) ? a.tasks : []
      const reviews = Array.isArray(a.reviews) ? a.reviews : []
      return preview([tasks[0]?.description || reviews[0]?.decision], {
        agent: tasks[0]?.executor, task: reviews[0]?.task_id, items: tasks.length + reviews.length
      })
    }
    case 'ask_user':
      return preview([], { items: count(a.questions) })
    case 'message_agent':
      return preview([a.target_agent_id], { characters: characters(a.message) })
    case 'reply_to_user':
      return preview([], { characters: characters(a.content) })
    case 'read_room_messages':
      return preview([], { limit: integer(a.limit) })
    case 'update_board':
      return preview([a.op, a.field])
    case 'send_bot_handoff':
      return preview([a.target_title || a.target_goal_id], { characters: characters(a.task) })
    case 'long_term_goal_get_context':
      return preview([a.application_query ?? a.setting_kind, a.setting_name])
    case 'long_term_goal_update_schedule':
      return preview([a.next_run_at], { items: count(a.next_tasks) })
    case 'long_term_goal_record_run_result':
      return preview([a.verificationTool], { items: count(a.evidence) })
    case 'long_term_goal_request_capability':
    case 'long_term_goal_propose_update':
      return preview([a.title || a.kind])
    case 'long_term_goal_apply_memory_compaction':
      return preview([], { items: count(a.memories) })
    case 'memory_add':
      return preview([a.scope || 'user'], { characters: characters(a.content) })
    case 'memory_search':
    case 'recall_context':
    case 'search_conversations':
    case 'search_transcript':
      return preview([], {
        query: a.query, scope: a.conversationId, filter: a.toolName || a.role, limit: integer(a.limit)
      })
    case 'read_transcript_range': {
      const id = integer(a.messageId)
      const range = '-' + (integer(a.before) ?? 3) + ' / +' + (integer(a.after) ?? 3)
      return preview([id ? '#' + id : ''], { scope: a.conversationId, range })
    }
    case 'computer_action':
      return preview([computerActionSummary(a)])
    case 'read_active_terminal':
      return preview([], { lines: integer(a.lines), limit: integer(a.max_chars) })
    case 'write_active_terminal':
      // Non-executed input can be a password or a reply to an interactive prompt.
      return a.execute === true ? preview([a.text]) : preview([], { characters: characters(a.text) })
    case 'web_search':
      return preview([a.query], { limit: integer(a.limit) })
    case 'web_fetch':
      return preview([host(a.url)], { query: a.query, limit: integer(a.max_chars) })
    case 'fetch_webpage': {
      const urls = Array.isArray(a.urls) ? a.urls : []
      const first = host(urls[0])
      return preview([first && urls.length > 1 ? first + ' +' + (urls.length - 1) : first], { query: a.query })
    }
    case 'open_workspace_tab': {
      const target = a.kind === 'browser' ? host(a.url) : a.file_path || a.root_path || project || a.title
      return preview([target || a.kind], { mode: a.kind })
    }
    case 'manage_workspace_tabs':
      return preview([a.action, a.tab_id || host(a.url) || a.file_path || a.cwd || a.kind])
    case 'read_current_page':
      return preview([a.mode || 'interactive', a.tab_id], { format: a.format, limit: integer(a.max_chars) })
    case 'interact_current_page':
      return pageInteraction(a)
    case 'fill_current_page_form':
      return preview([a.tab_id], { fields: count(a.fields) })
    case 'save_current_page_as_document':
      return preview([a.file_name || a.ref || a.selector], { scope: a.tab_id })
    case 'call_project_api':
      return preview([a.method, typeof a.path === 'string' && a.path.split(/[?#]/, 1)[0]], { project })
    case 'query_project_database':
    case 'analyze_project_data':
      return preview([a.analysis_type, a.database_path || project, record(a.options)?.table], { project })
    case 'get_project_logs':
      return preview([project], { filter: a.type, lines: integer(a.lines) })
    case 'get_project_status':
    case 'start_project_server':
    case 'restart_project_server':
    case 'project_dev_start':
    case 'project_dev_stop':
    case 'project_dev_restart':
    case 'open_project_app':
    case 'upgrade_project':
    case 'rebuild_project':
    case 'finalize_project':
    case 'clear_project_build_flag':
      return preview([project], { mode: a.mode })
    case 'generate_image':
    case 'edit_image':
    case 'generate_audio':
    case 'generate_video':
      return mediaInput(a)
    default:
      // Dynamic app, MCP and future tools have no trusted argument schema.
      // Even the property names can be user data. Retain only the count.
      return preview([], { fields: Object.keys(a).length || undefined })
  }
}
