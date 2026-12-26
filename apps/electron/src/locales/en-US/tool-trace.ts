import type { ToolFactKey } from '../../shared/tool-run-details'

const facts = {
  target: '{count}', path: '{count}', project: 'Project {count}', scope: 'Scope {count}', filter: 'Filter {count}',
  pattern: 'Pattern {count}', range: 'Range {count}', mode: 'Mode {count}', action: '{count}', format: 'Format {count}',
  model: 'Model {count}', limit: 'Limit {count}', items: '{count} item | {count} items',
  fields: '{count} field | {count} fields', characters: '{count} character | {count} characters',
  server: 'Server {count}', agent: 'Agent {count}', task: 'Task {count}', query: '{count}', operation: 'Operation {count}',
  sheet: 'Sheet {count}', lines: '{count} line | {count} lines', files: '{count} file | {count} files',
  matches: '{count} match | {count} matches', rows: '{count} row | {count} rows', columns: '{count} column | {count} columns',
  sheets: '{count} sheet | {count} sheets', slides: '{count} slide | {count} slides', pages: '{count} page | {count} pages',
  changes: '{count} change | {count} changes', tools: '{count} tool | {count} tools',
  messages: '{count} message | {count} messages', errors: '{count} error | {count} errors',
  warnings: '{count} warning | {count} warnings', truncated: 'Content truncated', httpStatus: 'HTTP {count}',
  totalLines: '{count} line in file | {count} lines in file', port: 'Port {count}', nextRunAt: 'Next run {count}',
  bytes: '{count} byte | {count} bytes', state: '{count}', host: '{count}'
} satisfies Record<ToolFactKey, string>

export default {
  facts,
  mediaId: 'Media ID {id}', fetchedAt: 'Fetched at {time}',
  operation: {
    click: 'Click', hover: 'Hover', focus: 'Focus', input: 'Type', fill: 'Fill', select: 'Select',
    batch_input: 'Fill multiple fields', extract: 'Extract', evaluate: 'Run script', press_key: 'Press key',
    scroll: 'Scroll', wait: 'Wait', navigate: 'Navigate', interactive: 'Interactive elements', article: 'Article',
    diagnostics: 'Diagnostics', text: 'Page text', list: 'List', activate: 'Switch to', close: 'Close'
  },
  state: {
    verified: 'Verified on disk', unverified: 'Write needs review',
    queued: 'Queued', running: 'Running', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled',
    pending: 'Pending', ready: 'Ready', stopped: 'Stopped', applied: 'Applied', posted: 'Posted',
    stored: 'Saved', deleted: 'Deleted', unchanged: 'Unchanged'
  },
  coding: 'Coding', chat: 'Chat', document: 'Documents', root: 'Root directory',
  userMemory: 'Personal memory', projectMemory: 'Project memory', agentMemory: 'Agent memory',
  target: 'Target', input: 'Parameters', output: 'Result', history: 'Progress', callId: 'Call ID',
  noDetails: 'No parameters or return data were recorded for this call.',
  showContent: 'View fetched content', nextLine: 'Continue from line {count}',
  attempts: 'The same failure occurred {count} times. Showing the first attempt.'
}
