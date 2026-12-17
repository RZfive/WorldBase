import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { fileWritePreviewEvents } from '../src/main/ai-harness/rust-harness-engine.ts'

const harness = path.dirname(fileURLToPath(import.meta.url))
const primary = path.join(harness, 'personal')
const sibling = path.join(harness, 'second')
const context = { workspaceRoot: primary, additionalWorkspaceRoots: [sibling], targetProjectId: 'default' }

function preview (name, result, args) {
  const [start, end] = fileWritePreviewEvents(name, JSON.stringify(result), context, harness, args)
  assert.equal(start.type, 'file_preview_start')
  assert.equal(end.type, 'file_preview_end')
  assert.equal(end.filePath, start.filePath)
  return start.filePath
}

test('workspace writes stay in the primary folder unless Rust returns an absolute path', () => {
  // This name also exists in the harness root. Its existence must not redirect the card.
  const name = path.basename(fileURLToPath(import.meta.url))
  assert.equal(preview('write_workspace_file', { success: true, file_path: name }), path.join(primary, name))
  // A folder opened during the turn may only be known to the renderer.
  const [pending] = fileWritePreviewEvents('write_workspace_file', { file_path: name }, {}, harness)
  assert.equal(pending.filePath, name)
  const file = path.join(sibling, '重跑记录 01', '执行清单.md')
  assert.equal(preview('patch_workspace_file', { file_path: file, patches_applied: 1 }), file)
  assert.equal(preview('local_write_file', { success: true, file_path: file }), file)
})

test('project patches use the tool project and doc_write uses the harness root', () => {
  const file = 'reports/耗时清单.csv'
  const result = { success: true, file_path: file, patches_applied: 1 }
  assert.equal(preview('patch_project_file', result, { project_id: 'alpha' }), path.join(harness, 'alpha', file))
  assert.equal(preview('edit_project_file', result), path.join(harness, 'default', file))
  assert.equal(preview('doc_write', { written: true, path: file, kind: 'csv' }), path.join(harness, file))
})

test('unsuccessful writes and shell output never produce written-file cards', () => {
  for (const [tool, result] of [
    ['write_workspace_file', { success: false, file_path: 'out.md' }],
    ['doc_write', { written: false, path: 'out.md' }],
    ['run_shell_command', { stdout: 'out.md', path: 'out.md' }]
  ]) assert.deepEqual(fileWritePreviewEvents(tool, result, context, harness), [])
})
