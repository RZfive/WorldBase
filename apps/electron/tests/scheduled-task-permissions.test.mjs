import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Panel = await loadSetupComponent(new URL('../src/renderer/components/settings/ScheduledTasksPanel.vue', import.meta.url))

async function mount (t) {
  const fixture = rendererFixture(t)
  fixture.document.hasFocus = () => false
  const calls = []
  fixture.window.electronAPI = {
    pickFolderWorkspace: async () => calls.push('pick'),
    runScheduledTaskNow: async () => calls.push('run'),
    saveScheduledTask: async () => calls.push('save')
  }
  const { state } = fixture.mount(Panel)
  await flush()
  state.tasks = ['other', 'report'].map(id => ({
    id, title: id, enabled: true, prompt: 'Review progress',
    selectedSkillIds: [], selectedMcpServerIds: [], readOnlyWorkspaceRoots: ['/approved'],
    schedule: { kind: 'daily', timeOfDay: '09:00' }, toolPolicy: 'standard',
    retryPolicy: { maxRetries: 0, retryDelayMinutes: 5 }
  }))
  state.selectedTaskId = 'other'
  state.reports = [{
    id: 'run', taskId: 'report', status: 'failed', error: 'Permission denied',
    progress: [{ kind: 'tool_end', toolFailed: true, failureCode: 'unsupportedQuery' }]
  }]
  state.openReport('run')
  return { state, calls }
}

test('permission review opens the exact task and focuses its folders without requesting access, saving or retrying', async t => {
  const { state, calls } = await mount(t)
  assert.equal(state.canCheckPermissions, true)
  await state.checkTaskPermissions('outdated')
  assert.equal(state.editing, false)
  state.permissionSettings = {
    focus: () => calls.push('focus'),
    scrollIntoView: () => calls.push('scroll')
  }
  await state.checkTaskPermissions('run')
  assert.equal(state.editing, true)
  assert.equal(state.activeReport, null)
  assert.equal(state.selectedTaskId, 'report')
  assert.equal(state.draft.id, 'report')
  assert.deepEqual(state.draft.readOnlyWorkspaceRoots, ['/approved'])
  assert.equal(state.draft.toolPolicy, 'standard')
  assert.deepEqual(calls, ['focus', 'scroll'])
})

test('permission review ignores recovered tools, unrelated failures, deleted tasks and unsaved drafts', async t => {
  const { state, calls } = await mount(t)
  const report = state.activeReport
  for (const status of ['running', 'completed', 'retrying']) {
    report.status = status
    assert.equal(state.canCheckPermissions, false)
  }
  report.status = 'failed'
  for (const code of ['notFound', 'unknownTool', undefined]) {
    report.progress[0].failureCode = code
    assert.equal(state.canCheckPermissions, false)
  }
  for (const code of ['denied', 'outsideWorkspace', 'protectedPath', 'workspaceChanged']) {
    report.progress[0].failureCode = code
    assert.equal(state.canCheckPermissions, true)
  }
  report.taskId = 'deleted'
  assert.equal(state.canCheckPermissions, false)
  report.taskId = 'report'
  state.startEdit()
  state.draft.prompt = 'Unsaved'
  state.openReport('run')
  assert.equal(state.canCheckPermissions, false)
  await state.checkTaskPermissions('run')
  assert.equal(state.draft.prompt, 'Unsaved')
  assert.deepEqual(calls, [])
})
