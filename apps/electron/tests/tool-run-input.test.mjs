import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { toolRunEventFromFrame } from '../src/main/ai-harness/tool-run-summary.ts'
import { buildCatalogSyncMessage } from '../src/main/settings/conversation-harness-sync.ts'

function input (name, args) {
  const event = toolRunEventFromFrame({ kind: 'tool_call', name, args, call_id: 'sample' })
  assert.equal(event.callId, 'sample')
  assert.doesNotMatch(JSON.stringify(event), /private/)
  return { ...event, facts: Object.fromEntries((event.input ?? []).map(({ key, value }) => [key, value])) }
}

test('input titles and facts distinguish local, project and document operations', () => {
  const local = input('local_write_file', { file_path: '/tmp/out.xlsx', office_data: { type: 'xlsx', sheets: [{ rows: ['private'] }] } })
  assert.equal(local.summary, '/tmp/out.xlsx')
  assert.equal(local.filePath, local.summary)
  assert.deepEqual(local.facts, { format: 'xlsx' })

  const read = input('read_project_file', { file_path: 'src/a.ts', project_id: 'p1', start_line: 24, max_lines: 70 })
  assert.equal(read.summary, 'src/a.ts:24')
  assert.equal(read.filePath, undefined)
  assert.deepEqual(read.facts, { project: 'p1', lines: 70 })
  const patch = input('patch_workspace_file', { file_path: 'docs.md', patches: [
    { start_line: 2, end_line: 4, content: 'private' }, { start_line: 8, end_line: 8, expected_line: 'private' }
  ] })
  assert.equal(patch.facts.range, '2–4, 8')
  const grep = input('grep_workspace', { pattern: 'search', output_mode: 'files_with_matches', max_results: 10, is_regexp: true })
  assert.equal(grep.summary, 'search')
  assert.deepEqual(grep.facts, { limit: 10, mode: 'files_with_matches', pattern: 'regex' })

  const draft = input('doc_draft', { artifact_id: 'doc-2', kind: 'xlsx', ops: [
    { op: 'xlsx_set_cell', address: 'C3', sheet: 'Sales', formula: '=private' },
    { op: 'xlsx_set_cell', address: 'F4', sheet: 'Sales', value: 'private' }
  ] })
  assert.equal(draft.summary, 'doc-2')
  assert.equal(draft.facts.range, 'Sales!C3, Sales!F4')
  assert.equal(draft.facts.changes, 2)
  const write = input('doc_write', { path: 'sales.xlsx', sheets: [{ name: 'Sales', rows: [['private'], ['private']] }] })
  assert.deepEqual(write.facts, { sheet: 'Sales', rows: 2 })
  assert.equal(input('read_document', { artifact_id: 'doc-2', chunk_index: 0, max_chars: 123 }).facts.range, '#1')
  assert.equal(input('doc_parse', { path: '/tmp/test.pdf' }).summary, '/tmp/test.pdf')
  assert.equal(input('coding_edit', { file_path: 'main.ts', operation: 'replace', selector: { name: 'run' }, replacement: 'private' }).summary,
    'replace · main.ts · run')
  assert.equal(input('coding_apply', { edits: [{ file_path: 'main.ts', replacement: 'private' }] }).summary, 'main.ts')
  assert.equal(input('coding_verify', { changed_files: ['a', 'b'] }).facts.files, 2)
})

test('local history can show search terms and scope without feeding them back into transcript search', () => {
  assert.equal(input('long_term_goal_get_context', { application_query: '库存' }).summary, '库存')
  for (const name of ['search_transcript', 'search_conversations', 'recall_context', 'memory_search']) {
    const event = input(name, { query: 'design     review', limit: 10 })
    assert.deepEqual(event.facts, { query: 'design review', limit: 10 })
    const sync = buildCatalogSyncMessage({ role: 'assistant', blocks: [{ kind: 'tool', toolRun: event }] })
    assert.doesNotMatch(JSON.stringify(sync), /design review/)
  }
  assert.equal(input('memory_add', { scope: 'project', content: 'private', tags: ['private'] }).summary, 'project')
  assert.deepEqual(input('read_transcript_range', { messageId: 123, conversationId: 'thread', before: 0, after: 5 }).facts,
    { scope: 'thread', range: '-0 / +5' })
})

test('browser previews prefer a reference or host and never store typed text, script bodies or signed links', () => {
  const url = 'https://user:private@example.org/private?token=private#private'
  assert.equal(input('fetch_webpage', { urls: [url] }).summary, 'example.org')
  assert.equal(input('interact_current_page', { action: 'navigate', url }).summary, 'navigate · example.org')
  assert.equal(input('interact_current_page', { action: 'input', ref: 'e24', value: 'private', text: 'private' }).summary, 'input · e24')
  assert.equal(input('interact_current_page', { action: 'input', value: 'private' }).summary, 'input')
  assert.equal(input('interact_current_page', { action: 'input', selector: '[value="private"]' }).summary, 'input')
  assert.equal(input('interact_current_page', { action: 'press_key', key: 'Enter' }).summary, 'press_key · Enter')
  assert.equal(input('interact_current_page', { action: 'press_key', key: 'private' }).summary, 'press_key')
  assert.equal(input('interact_current_page', { action: 'evaluate', script: 'private' }).summary, 'evaluate')
  assert.equal(input('fill_current_page_form', { fields: [{ value: 'private' }] }).facts.fields, 1)
  assert.equal(input('call_project_api', { method: 'GET', path: '/data?key=private', body: 'private' }).summary, 'GET · /data')
  assert.equal(input('write_active_terminal', { execute: false, text: 'private' }).facts.characters, 7)
})

test('app, media, task and extension previews retain just identifying fields and counts', () => {
  assert.equal(input('query_project_database', { project_id: 'p1', sql: 'SELECT private' }).summary, 'p1')
  assert.equal(input('generate_image', { model: 'example', prompt: 'private', tasks: [{ prompt: 'private' }] }).summary, 'example')
  assert.equal(input('generate_video', { prompt: 'private', title: 'Sunrise', resolution: '1080p', ratio: '16:9' }).facts.format, '1080p · 16:9')
  assert.equal(input('create_lightweight_app', { name: 'Notes', tsx: 'private', actions: [{ code: 'private' }] }).facts.tools, 1)
  assert.equal(input('read_lightweight_app', { id: 'app-2' }).summary, 'app-2')
  assert.equal(input('spawn_subagents', { tasks: [{ description: 'Review', prompt: 'private', system_prompt: 'private' }] }).summary, 'Review')
  assert.equal(input('run_local_agent', { agentId: 'codex', task: 'private' }).summary, 'codex')
  assert.equal(input('install_mcp_server', { name: 'docs', transport: 'stdio', env: { token: 'private' }, args: ['private'] }).summary, 'docs')
  for (const name of ['mcp__server__operation__123abc', 'app__wb_123456789012345678__find', 'new_tool']) {
    const call = input(name, { private: 'private', nested: { value: 'private' } })
    assert.deepEqual(call.input, [{ key: 'fields', value: 2 }])
    assert.equal(call.summary, undefined)
  }
})

test('facts are bounded, sanitized before clipping, and preserve complete clickable paths separately', () => {
  const path = '/work/' + 'project/'.repeat(80) + 'index.ts'
  const file = input('read_workspace_file', { file_path: path })
  assert.equal(file.summary.length, 72)
  assert.equal(file.filePath, path)
  assert.equal(input('read_workspace_file', { file_path: '/work/token=private' }).filePath, undefined)
  assert.equal(input('view_image', { path: 'data:image/png;base64,private' }).summary, undefined)
  assert.equal(input('web_search', { query: 'TOKEN=private' }).summary, 'TOKEN=[redacted]')
  const tool = input('search_tools', { query: 'x'.repeat(800) + ' Bearer private' })
  assert.equal(tool.summary.length, 72)
  assert.equal(tool.facts.target.length, 320)
  assert.equal(input('search_conversations', { query: { value: 'private' }, limit: -1 }).input, undefined)
  assert.equal(input('read_workspace_file', null).summary, undefined)
})
