import type { ToolFact, ToolFactKey } from '../../shared/tool-run-details.js'
import { receipt } from './tool-run-details.js'
import { characters, compact, count, host, integer, record, text, type Fields } from './tool-run-fields.js'

type Facts = Partial<Record<ToolFactKey, number | string | undefined>>

// Keep numeric zeroes. They distinguish an empty result from a missing receipt.
function facts (values: Facts): ToolFact[] {
  const result: ToolFact[] = []
  for (const key of Object.keys(values) as ToolFactKey[]) {
    const value = values[key]
    if (value !== undefined && value !== '') result.push({ key, value })
  }
  return result
}

function oneOf (value: unknown, values: string[]): string | undefined {
  return typeof value === 'string' && values.includes(value) ? value : undefined
}

function state (value: unknown): string | undefined {
  return oneOf(value, ['queued', 'running', 'completed', 'failed', 'cancelled', 'pending', 'ready', 'stopped', 'applied', 'posted'])
}

// A missing flag is common in older receipts. A false flag means the host
// couldn't confirm the write, not necessarily that the write failed.
function verification (flag: unknown): string | undefined {
  return flag === true ? 'verified' : flag === false ? 'unverified' : undefined
}

function id (value: unknown): string {
  return typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value) ? text(value) : ''
}

function timestamp (value: unknown): string | undefined {
  if (typeof value === 'string' && value.length <= 40 && /^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value))) return value
}

function truncated (flag: unknown): number | undefined {
  return flag === true ? 1 : undefined
}

function pageHost (value: unknown): string {
  return compact(text(host(value)), 160)
}

function pathLabel (value: unknown): string {
  if (typeof value !== 'string' || /[\x00-\x1f\u202a-\u202e?]|:\/\/|^data:/i.test(value)) return ''
  return compact(text(value), 160)
}

// Only sample declared path fields. A grep match also contains source text
// and surrounding lines. Neither the match nor the file contents are logged.
function paths (entries: unknown, field?: string): ToolFact[] {
  if (!Array.isArray(entries)) return []
  const selected = new Set<string>()
  for (const entry of entries.slice(0, 24)) {
    const path = pathLabel(field ? record(entry)?.[field] : entry)
    if (path) selected.add(path)
    if (selected.size === 3) break
  }
  return [...selected].map(value => ({ key: 'path', value }))
}

function documentFacts (name: string, data: Fields): ToolFact[] {
  const format = oneOf(data.kind ?? data.file_type ?? data.fileType, [
    'csv', 'xlsx', 'docx', 'pptx', 'pdf', 'markdown', 'text', 'json', 'md', 'txt'
  ])
  const sheet = Array.isArray(data.sheets) && data.sheets.length === 1 ? record(data.sheets[0]) : undefined
  // Sparse worksheet rows are [address, value] cells, not physical rows.
  const rows = sheet?.sparse === true ? undefined : sheet?.rows ?? data.rows
  const changes = record(data.changes)
  return facts({
    path: pathLabel(data.fileName), format, pages: integer(data.pages), slides: integer(data.slides ?? data.slide_count),
    sheets: count(data.sheets), rows: count(rows), columns: count(data.header),
    changes: integer(record(changes?.counts)?.total) ?? count(data.changes), items: count(data.selections),
    characters: characters(data.content ?? data.text), bytes: integer(data.size), truncated: truncated(data.truncated),
    state: name === 'doc_write' || name === 'local_write_file' ? verification(data.readback_checked) : undefined
  })
}

function pageFacts (data: Fields): ToolFact[] {
  const page = record(data.page)
  const action = record(data.action_result) ?? data
  return facts({
    host: pageHost(page?.url ?? action.url), fields: integer(action.filled) ?? count(page?.formFields),
    matches: count(action.matches ?? page?.results), items: integer(action.completed) ?? count(page?.interactiveElements),
    errors: count(page?.errors), characters: characters(action.text ?? page?.text ?? page?.textPreview),
    truncated: truncated(action.truncated === true || page?.truncated === true || page?.fullTextAvailable === false)
  })
}

function appFacts (data: Fields): ToolFact[] {
  // App actions can return arbitrary user data. Only expose its shape.
  const value = data.data
  const object = record(value)
  return facts({
    items: count(value), fields: object ? Object.keys(object).length : undefined,
    characters: characters(value), warnings: count(data.warnings) || undefined
  })
}

function deletion (data: Fields): ToolFact[] {
  if (data.skipped === true || data.deleted === false) return facts({ state: 'unchanged' })
  return data.deleted === true || data.success === true ? facts({ state: 'deleted' }) : []
}

function fileFacts (name: string, data: Fields): ToolFact[] | undefined {
  switch (name) {
    case 'list_workspace_files':
    case 'list_project_files': return paths(data.entries, 'path')
    case 'list_dir': return [...facts({ items: count(data.entries) }), ...paths(data.entries, 'name')]
    case 'glob_workspace':
    case 'glob_search': return paths(data.matches, 'path')
    case 'grep_workspace':
    case 'grep_search': {
      const files = data.output_mode === 'files_with_matches' ? paths(data.files) : paths(data.matches ?? data.counts, 'file')
      return [...facts({ files: integer(data.files_matched) }), ...files]
    }
    case 'glob': return [...facts({ files: count(data.files) }), ...paths(data.files)]
    case 'grep': return [...facts({ matches: count(data.hits) }), ...paths(data.hits, 'path')]
    case 'read_project_file':
    case 'read_workspace_file': {
      // The separately recorded stats cover the requested segment. Large logs
      // may not have been scanned to EOF and therefore have no known total.
      const total = integer(data.total_lines)
      if (total === data.end_line && (data.start_line === 1 || data.start_line === 0)) return []
      return facts({ totalLines: total })
    }
    case 'write_workspace_file':
    case 'edit_workspace_file':
    case 'patch_workspace_file':
    case 'patch_project_file':
      return facts({ state: verification(data.verified), totalLines: integer(data.new_lines), truncated: truncated(data.content_truncated) })
    case 'read_file':
    case 'write_file': return facts({ bytes: integer(data.size ?? data.bytes_written) })
    case 'edit_file':
    case 'patch_file': return facts({ changes: integer(data.replaced ?? data.patches_applied) })
    case 'delete_file':
    case 'delete_project_file':
    case 'delete_workspace_file': return deletion(data)

    case 'local_read_file':
    case 'local_write_file':
    case 'doc_parse':
    case 'doc_draft':
    case 'doc_write':
    case 'read_document': return documentFacts(name, data)
    case 'list_documents': return [...facts({ files: count(data.documents) }), ...paths(data.documents, 'fileName')]
  }
}

function workspaceFacts (name: string, data: Fields): ToolFact[] | undefined {
  switch (name) {
    case 'save_current_page_as_document':
      return facts({ path: pathLabel(data.file_name), characters: integer(data.total_length), truncated: truncated(data.truncated) })
    case 'read_current_page':
    case 'interact_current_page':
    case 'fill_current_page_form': return pageFacts(data)
    case 'manage_workspace_tabs': return facts({ items: count(data.tabs), host: pageHost(record(data.tab)?.url) })
    case 'open_workspace_tab': return facts({ path: pathLabel(data.cwd), host: pageHost(record(data.requested)?.url) })
    case 'read_active_terminal':
    case 'write_active_terminal': {
      const output = record(data.output) ?? data
      return facts({ path: pathLabel(output.cwd), characters: characters(output.text) ?? integer(data.wrote), truncated: truncated(output.truncated) })
    }
  }
}

function conversationFacts (name: string, data: Fields): ToolFact[] | undefined {
  switch (name) {
    case 'memory_delete': return deletion(data)
    case 'memory_add': return facts({ state: data.stored === true ? 'stored' : undefined })
    case 'memory_search':
    case 'recall_context':
    case 'search_transcript':
      return facts({ matches: integer(data.hitCount) ?? count(data.hits), truncated: truncated(data.truncated) })
    case 'manage_canvas':
      return facts({ scope: id(data.projectId), items: count(data.createdNodeIds ?? data.projects ?? data.nodes) })
    case 'manage_launcher':
    case 'manage_image_library':
    case 'manage_app_settings':
    case 'manage_scheduled_tasks':
    case 'manage_long_term_goals':
    case 'manage_conversations':
      return facts({
        state: state(data.status), task: id(data.taskId), scope: id(data.conversationId || data.goalId),
        items: count(data.conversations ?? data.projects ?? data.tasks ?? data.reports ?? data.items) ?? integer(data.changes)
      })
    case 'search_conversations':
      return facts({ matches: integer(data.resultCount) ?? count(data.results), truncated: truncated(data.truncated) })
    case 'read_room_messages':
    case 'read_transcript_range':
      return facts({ messages: count(data.messages), truncated: truncated(data.truncated) })
    case 'ask_user': return facts({ items: count(data.answers) })
    case 'manage_todo_list':
    case 'todo_read':
    case 'todo_write': return facts({ items: count(data.items ?? data.todos) ?? integer(data.count) })
  }
}

function integrationFacts (name: string, data: Fields): ToolFact[] | undefined {
  switch (name) {
    case 'search_tools': {
      const activated = Array.isArray(data.activated) ? data.activated.slice(0, 3).map(id).filter(Boolean) : []
      return facts({ matches: count(data.candidates), tools: count(data.activated), action: compact(activated.join(' · '), 160) })
    }
    case 'skill_list': return facts({ items: count(data.skills) })
    case 'run_skill':
    case 'skill_run': return facts({ characters: characters(data.instructions ?? data.text), files: count(data.files) })
    case 'install_skill': return facts({ target: id(record(data.installed)?.name) })
    case 'manage_plugins': return facts({ items: count(data.plugins), target: id(data.changedPluginId) })
    case 'install_mcp_server': return facts({ server: id(data.server_id) })
    case 'mcp_list_servers': return facts({ items: count(data.servers) })
    case 'mcp_list_prompts':
    case 'mcp_list_resources': return facts({ items: count(data.prompts ?? data.resources ?? data.servers) })
    case 'mcp_get_prompt': return facts({ messages: count(data.messages) })
    case 'mcp_read_resource': return facts({ items: count(data.contents) })
    case 'read_lightweight_app': {
      const app = record(data.app)
      return facts({ items: count(data.apps), format: oneOf(app?.format, ['tsx', 'html', 'headless']), tools: count(app?.actions) })
    }
  }
  if (name === 'mcp_call' || name.startsWith('mcp__')) {
    return facts({ items: count(data.content), state: data.is_error === true ? 'failed' : undefined })
  }
  if (name.startsWith('app__')) return appFacts(data)
}

function projectFacts (name: string, data: Fields): ToolFact[] | undefined {
  switch (name) {
    case 'list_projects':
    case 'project_list': return facts({ items: count(data.projects) })
    case 'get_project_logs': return facts({ items: count(data.logs) })
    case 'query_project_database': return facts({ rows: integer(data.rowCount) ?? count(data.rows) })
    case 'analyze_project_data': return facts({ items: count(data.tables), rows: count(data.data) })
    case 'call_project_api': {
      const status = integer(data.status)
      return status && status >= 100 && status < 600 ? facts({ httpStatus: status }) : []
    }
    case 'project_dev_stop': return facts({ state: data.stopped === true ? 'stopped' : undefined })
    case 'get_project_status':
    case 'create_project':
    case 'upgrade_project':
    case 'start_project_server':
    case 'restart_project_server':
    case 'project_dev_start':
    case 'project_dev_restart':
    case 'rebuild_project':
    case 'finalize_project': {
      const port = integer(data.port)
      return facts({
        state: state(data.runtimeStatus ?? data.status) ?? (data.ready === true ? 'ready' : undefined),
        port: port && port <= 65535 ? port : undefined, project: name === 'create_project' ? id(data.project_id ?? data.projectId) : '',
        warnings: count(data.warnings), files: count(data.created)
      })
    }
    case 'coding_apply':
      return [...facts({ changes: integer(data.totalEdits), files: count(data.results) }), ...paths(data.results, 'filePath')]
    case 'coding_edit': return facts({ bytes: integer(data.bytesWritten) })
    case 'coding_project': return facts({ files: count(data.files), matches: count(data.symbols ?? data.imports), errors: count(data.parseErrors) })
    case 'coding_fix_dependencies': return facts({ items: count(data.outcomes), state: data.applied === true ? 'applied' : undefined })
    case 'coding_verify': return facts({ items: count(data.outcomes), state: data.passed === false ? 'failed' : undefined })
    case 'coding_lsp': return facts({ items: count(data.diagnostics) })
    case 'coding_diagnose': {
      const report = record(data.diagnosis)
      return facts({ errors: integer(report?.errorCount), warnings: integer(report?.warningCount), files: count(report?.affectedFiles) })
    }
  }
}

function taskFacts (name: string, data: Fields): ToolFact[] | undefined {
  switch (name) {
    case 'create_scheduled_task':
    case 'schedule_create': {
      const task = record(data.task ?? data.entry)
      return facts({ task: id(task?.id), nextRunAt: timestamp(task?.nextRunAt) })
    }
    case 'schedule_delete': return deletion(data)
    case 'list_scheduled_tasks':
    case 'schedule_list': return facts({ items: count(data.tasks ?? data.schedules) })
    case 'start_async_task': return facts({ state: state(data.status), task: id(data.task_id) })
    case 'get_task_status': return facts({ state: state(data.status) })
    case 'create_agent': return facts({ agent: id(record(data.agent)?.id) })
    case 'create_agent_group': return facts({ items: count(record(data.group)?.memberAgentIds) })
    case 'list_agent_workspace_catalog':
    case 'discover_local_agents': return facts({ items: count(data.agents), tools: count(data.tools) })
    case 'spawn_subagents': return facts({ items: count(data.results), errors: integer(data.failed_count) })
    case 'run_local_agent': return facts({ characters: characters(data.text) })
    case 'invite_local_agent':
    case 'handoff_room_task':
    case 'message_agent':
    case 'reply_to_user':
    case 'update_board':
    case 'send_bot_handoff':
    case 'long_term_goal_request_capability':
      return facts({ state: state(data.status) })
    case 'list_bot_handoffs': return facts({ items: count(data.handoffs) })
    case 'long_term_goal_get_context':
      return facts({ matches: count(data.matches ?? data.memoryMatches ?? data.actions), items: count(record(data.goal)?.nextTasks) })
    case 'long_term_goal_propose_update': return facts({ state: data.requiresConfirmation === true ? 'pending' : undefined })
    case 'long_term_goal_record_run_result':
    case 'long_term_goal_update_schedule': return facts({ nextRunAt: timestamp(data.nextRunAt), items: count(data.nextTasks) })
    case 'long_term_goal_run_acceptance_checks': {
      const checks = record(data.acceptanceChecks)
      return facts({ items: integer(checks?.total), errors: integer(checks?.failedCount) })
    }
  }
}

/** Presentation only. Fields are picked per tool, never by scanning arbitrary
 * results for recognizable property names. Do not add these to model context. */
export function toolOutputFacts (name: string, content: unknown): ToolFact[] {
  const data = receipt(content)
  if (!data) {
    // Rust bounds large results before emitting them. Don't expose the cache
    // path or try to recover fields from incomplete JSON.
    if (typeof content === 'string' && (content.startsWith('[Tool result persisted to file]\n') ||
      content.includes('\n\n...[TRUNCATED: '))) return [{ key: 'truncated', value: 1 }]
    return []
  }

  return fileFacts(name, data) ??
    workspaceFacts(name, data) ??
    conversationFacts(name, data) ??
    integrationFacts(name, data) ??
    projectFacts(name, data) ??
    taskFacts(name, data) ??
    []
}
