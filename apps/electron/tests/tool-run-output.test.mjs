import assert from 'node:assert/strict'
import test from 'node:test'

import './register-ts-hooks.mjs'
import { toolOutputFacts } from '../src/main/ai-harness/tool-run-output.ts'
import { toolRunEventFromFrame } from '../src/main/ai-harness/tool-run-summary.ts'

const output = (name, data) => toolRunEventFromFrame({ kind: 'tool_result', name, content: JSON.stringify(data) })
const pairs = (name, data) => toolOutputFacts(name, data).map(({ key, value }) => [key, value])

test('search receipts keep the original statistics and a bounded sample of distinct paths', () => {
  assert.deepEqual(pairs('long_term_goal_get_context', { actions: [{ description: 'private' }] }), [['matches', 1]])
  const matches = ['src/a.ts', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'].map(file => ({
    file, line: 8, content: 'private match', context_before: ['private line']
  }))
  const event = output('grep_workspace', { matches, total_matches: 5, files_matched: 4 })
  assert.deepEqual(event.stats, { kind: 'matches', count: 5 })
  assert.deepEqual(event.output, [
    { key: 'files', value: 4 },
    { key: 'path', value: 'src/a.ts' }, { key: 'path', value: 'src/b.ts' }, { key: 'path', value: 'src/c.ts' }
  ])
  assert.deepEqual(pairs('grep_search', { counts: [{ file: 'docs/readme.md', count: 12 }] }), [['path', 'docs/readme.md']])
  assert.deepEqual(pairs('grep_workspace', { output_mode: 'files_with_matches', files: ['留存.csv'] }), [['path', '留存.csv']])
  assert.deepEqual(pairs('glob_search', { matches: ['private', { path: 'test.ts', content: 'private' }] }), [['path', 'test.ts']])
  assert.deepEqual(pairs('list_project_files', { entries: [{ path: 'test.ts' }] }), [['path', 'test.ts']])
  assert.deepEqual(pairs('list_workspace_files', { entries: [{ path: 'src', children: [{ path: 'private' }] }] }), [['path', 'src']])
  assert.equal(toolRunEventFromFrame({ kind: 'tool_result', name: 'grep_workspace', isError: true, content: { matches } }).output, undefined)
})

test('file totals describe the entire file and readback flags are reported only when present', () => {
  const event = output('read_workspace_file', { total_lines: 52, start_line: 8, end_line: 10, content: 'private' })
  assert.deepEqual(event.stats, { kind: 'lines', start: 8, end: 10 })
  assert.deepEqual(event.output, [{ key: 'totalLines', value: 52 }])
  assert.deepEqual(pairs('read_workspace_file', { total_lines: null, start_line: 8, end_line: 10 }), [])
  assert.deepEqual(pairs('read_project_file', { total_lines: 10, start_line: 1, end_line: 10 }), [])
  assert.deepEqual(pairs('write_workspace_file', { verified: true, after_content: 'private' }), [['state', 'verified']])
  assert.deepEqual(pairs('patch_workspace_file', { verified: false, new_lines: 21 }), [['state', 'unverified'], ['totalLines', 21]])
  assert.deepEqual(pairs('edit_workspace_file', { after_content: 'private' }), [])
  assert.deepEqual(pairs('doc_write', { readback_checked: true }), [['state', 'verified']])
})

test('document, draft and spreadsheet facts omit text, cells, formulas and change bodies', () => {
  assert.deepEqual(pairs('read_document', { fileName: '工作报告.md', content: '甲🦄', chunkIndex: 0 }),
    [['path', '工作报告.md'], ['characters', 2]])
  assert.deepEqual(pairs('doc_parse', {
    kind: 'xlsx', sheets: [{ name: 'private', rows: [['private'], [2]], formulas: { A2: 'private' } }]
  }), [['format', 'xlsx'], ['sheets', 1], ['rows', 2]])
  for (const sheets of [[{ sparse: true, rows: [['A600', 'private']] }], [{ rows: [[1]] }, { rows: [[2]] }]]) {
    assert.deepEqual(pairs('doc_parse', { kind: 'xlsx', sheets }), [['format', 'xlsx'], ['sheets', sheets.length]])
  }
  assert.deepEqual(pairs('doc_parse', { kind: 'csv', header: ['private', 'id'], rows: [] }),
    [['format', 'csv'], ['rows', 0], ['columns', 2]])
  assert.deepEqual(pairs('doc_draft', { fileType: 'docx', changes: { items: [{ before: 'private' }], counts: { total: 5 } } }),
    [['format', 'docx'], ['changes', 5]])
  assert.deepEqual(pairs('doc_write', { kind: 'pptx', slide_count: 7 }), [['format', 'pptx'], ['slides', 7]])
  assert.deepEqual(pairs('local_write_file', { size: 10, message: 'private' }), [['bytes', 10]])
})

test('memory, transcript, agent and skill output is reduced to counts and explicit states', () => {
  for (const name of ['memory_search', 'search_transcript', 'recall_context']) {
    assert.deepEqual(pairs(name, { hits: [{ snippet: 'private' }], query: 'private', truncated: true }),
      [['matches', 1], ['truncated', 1]])
  }
  for (const [name, data, expected] of [
    ['memory_add', { id: 'private', stored: true }, [['state', 'stored']]],
    ['memory_delete', { deleted: false }, [['state', 'unchanged']]],
    ['read_transcript_range', { messages: [{ content: 'private' }] }, [['messages', 1]]],
    ['search_conversations', { resultCount: 0, query: 'private' }, [['matches', 0]]],
    ['ask_user', { answers: [{ answer: 'private' }] }, [['items', 1]]],
    ['run_local_agent', { text: 'private' }, [['characters', 7]]],
    ['spawn_subagents', { results: [{ text: 'private' }], failed_count: 0 }, [['items', 1], ['errors', 0]]],
    ['skill_run', { instructions: 'private', files: ['private'] }, [['characters', 7], ['files', 1]]],
    ['search_tools', { candidates: [{ title: 'private' }], activated: ['read_document'] },
      [['matches', 1], ['tools', 1], ['action', 'read_document']]],
    ['start_async_task', { status: 'queued', task_id: 'task_1' }, [['state', 'queued'], ['task', 'task_1']]],
    ['create_scheduled_task', { task: { id: 'job_1', prompt: 'private', nextRunAt: '2026-09-10T12:00:00Z' } },
      [['task', 'job_1'], ['nextRunAt', '2026-09-10T12:00:00Z']]],
    ['long_term_goal_propose_update', { requiresConfirmation: true, proposal: 'private' }, [['state', 'pending']]],
    ['long_term_goal_run_acceptance_checks', { acceptanceChecks: { total: 2, failedCount: 1, results: ['private'] } },
      [['items', 2], ['errors', 1]]]
  ]) assert.deepEqual(pairs(name, data), expected, name)
})

test('web automation never includes URLs, form values, page text, or terminal output', () => {
  const url = 'https://private:private@example.com/private?token=private#private'
  const page = { url, formFields: [{ value: 'private' }], textPreview: 'private', fullTextAvailable: false }
  assert.deepEqual(pairs('read_current_page', { page }), [
    ['host', 'example.com'], ['fields', 1], ['characters', 7], ['truncated', 1]
  ])
  assert.deepEqual(pairs('fill_current_page_form', { action_result: { filled: 0, result: 'private' } }), [['fields', 0]])
  assert.deepEqual(pairs('manage_workspace_tabs', { tabs: [{ title: 'private' }], tab: { url } }), [['items', 1], ['host', 'example.com']])
  assert.deepEqual(pairs('read_active_terminal', { cwd: '/tmp', text: 'private' }), [['path', '/tmp'], ['characters', 7]])
  assert.deepEqual(pairs('write_active_terminal', { wrote: 3, output: { text: 'private' } }), [['characters', 7]])
})

test('projects, coding and extensions retain diagnostics, result counts and status only', () => {
  for (const [name, data, expected] of [
    ['call_project_api', { status: 404, body: 'private' }, [['httpStatus', 404]]],
    ['query_project_database', { rowCount: 1, rows: [{ value: 'private' }] }, [['rows', 1]]],
    ['get_project_status', { status: 'running', port: 1234, recent_error_logs: ['private'] }, [['state', 'running'], ['port', 1234]]],
    ['coding_apply', { totalEdits: 3, results: [{ filePath: 'main.rs', changes: ['private'] }] },
      [['changes', 3], ['files', 1], ['path', 'main.rs']]],
    ['coding_diagnose', { diagnosis: { errorCount: 2, warningCount: 0, summary: 'private' } }, [['errors', 2], ['warnings', 0]]],
    ['coding_verify', { passed: false, outcomes: [{ stdout: 'private' }] }, [['items', 1], ['state', 'failed']]],
    ['read_lightweight_app', { app: { format: 'tsx', tsx: 'private', actions: [{ code: 'private' }] } },
      [['format', 'tsx'], ['tools', 1]]],
    ['app__wb_sales', { data: { private: 'private' }, warnings: [] }, [['fields', 1]]],
    ['mcp__foo__bar', { content: [{ text: 'private' }], structured_content: { private: 'private' } }, [['items', 1]]]
  ]) assert.deepEqual(pairs(name, data), expected, name)
})

test('invalid receipts, nested secrets, oversized display strings and unknown tools stay bounded', () => {
  for (const [name, data] of [
    ['unknown', { status: 'running', content: ['private'], path: 'private', data: 'private', projects: [] }],
    ['get_project_status', { status: 'private', port: 65536 }],
    ['create_scheduled_task', { task: { id: 'https://private', nextRunAt: 'private' } }],
    ['doc_parse', { slides: -3, kind: 'private', pages: Number.MAX_SAFE_INTEGER + 1 }],
    ['read_document', { fileName: 'data:image/png;base64,private' }],
    ['grep_workspace', { matches: ['private', { file: 'private\nsecret' }, { file: 'https://private' }] }],
    ['get_task_status', '{"status":"running"'],
    ['skill_list', null]
  ]) assert.deepEqual(pairs(name, data), [], name)
  const paths = pairs('glob_search', { matches: [{ path: 'api_key=private' }, { path: 'a'.repeat(600) }] })
  assert.doesNotMatch(JSON.stringify(paths), /private/)
  assert.ok(paths.every(([, value]) => value.length <= 160))
  assert.deepEqual(pairs('doc_parse', '[Tool result persisted to file]\nPath: private\nPreview: private'), [['truncated', 1]])
})

test('desktop operations show receipt IDs and counts without copying requests or answers', () => {
  assert.deepEqual(pairs('manage_conversations', {
    status: 'completed', taskId: 'handoff-123', conversationId: 'receiver', answer: 'private', message: 'private'
  }), [['state', 'completed'], ['task', 'handoff-123'], ['scope', 'receiver']])
  assert.deepEqual(pairs('manage_app_settings', { changes: 2, settings: { fontFamily: 'private' } }), [['items', 2]])
  assert.deepEqual(pairs('manage_image_library', { items: [{ tags: ['private'] }] }), [['items', 1]])
})

test('a failed project HTTP operation is never evidence of success and retains only its status', () => {
  for (const isError of [true, false]) {
    for (const status of [302, 403, 500, 503]) {
      const data = { status, ok: false, headers: { token: 'private' }, body: { error: 'private' } }
      const event = toolRunEventFromFrame({ kind: 'tool_result', name: 'call_project_api', isError,
        content: isError ? JSON.stringify(data) : data })
      assert.equal(event.error, 'Project API returned HTTP ' + status)
      assert.deepEqual(event.output, [{ key: 'httpStatus', value: status }])
      assert.doesNotMatch(JSON.stringify(event), /private/)
    }
  }
  assert.equal(output('call_project_api', { status: 204, ok: true }).error, undefined)
  assert.equal(output('call_project_api', { status: 500 }).error, 'Project API returned HTTP 500')
})
