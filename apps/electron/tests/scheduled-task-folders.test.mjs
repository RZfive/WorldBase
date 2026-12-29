import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Panel = await loadSetupComponent(new URL('../src/renderer/components/settings/ScheduledTasksPanel.vue', import.meta.url))

test('only a user selection grants a single writable folder and both grants remain separate across edits', async t => {
  const fixture = rendererFixture(t)
  let saved, selection
  const read = '/work/日报'
  const work = '/work/日报 output'
  fixture.window.electronAPI = {
    listScheduledTasks: async () => saved ? [saved] : [],
    saveScheduledTask: async task => (saved = structuredClone(task)),
    pickFolderWorkspace: async ({ multiple }) => {
      const [path, isMulti] = selection
      assert.equal(multiple, isMulti)
      return { canceled: !path, rootPath: path }
    }
  }
  const { state } = fixture.mount(Panel)
  await flush()
  state.startAdd()
  const generated = { prompt: 'Prepare report', workspaceRoot: '/private', workspace_root: '/other' }
  state.applyGeneratedDraft(generated)
  assert.equal(state.draft.workspaceRoot, null)
  selection = [read, true]
  await state.addReadOnlyFolders()
  for (const folder of [read, '/work', read + '/nested']) {
    selection = [folder, false]
    await state.pickTaskFolders('work')
    assert.equal(state.draft.workspaceRoot, null)
    assert.match(state.statusMessage, /互相包含/)
  }
  selection = [work, false]
  await state.pickTaskFolders('work')
  state.applyGeneratedDraft(generated)
  selection = [undefined, false]
  await state.pickTaskFolders('work')
  selection = [work + '/nested', true]
  await state.addReadOnlyFolders()
  assert.deepEqual(state.draft.readOnlyWorkspaceRoots, [read])
  assert.equal(state.draft.workspaceRoot, work)
  await state.saveDraft()
  assert.equal(saved.workspaceRoot, work)
  await state.toggleSelectedTaskEnabled()
  assert.equal(saved.workspaceRoot, work)
  state.startEdit()
  assert.equal(state.draft.workspaceRoot, work)
  state.draft.workspaceRoot = null
  await state.saveDraft()
  assert.equal(saved.workspaceRoot, null)
  assert.deepEqual(saved.readOnlyWorkspaceRoots, [read])
})

test('schedule editor keeps selected read-only folders through AI drafts, save, toggle and removal', async t => {
  const fixture = rendererFixture(t)
  let saved
  const roots = ['/work/project one', '/work/日报']
  fixture.window.electronAPI = {
    listScheduledTasks: async () => saved ? [saved] : [],
    saveScheduledTask: async task => (saved = structuredClone(task)),
    pickFolderWorkspace: async options => {
      assert.equal(options.multiple, true)
      return { canceled: false, rootPaths: [...roots, roots[1] + '/'] }
    }
  }
  const { state } = fixture.mount(Panel)
  await flush()
  state.startAdd()
  await state.addReadOnlyFolders()
  await state.addReadOnlyFolders()
  state.applyGeneratedDraft({
    prompt: 'Read project reports', read_only_workspace_roots: ['/other'], readOnlyWorkspaceRoots: ['/other']
  })
  assert.deepEqual(state.draft.readOnlyWorkspaceRoots, roots)
  await state.saveDraft()
  assert.deepEqual(saved.readOnlyWorkspaceRoots, roots)
  await state.toggleSelectedTaskEnabled()
  assert.equal(saved.enabled, false)
  assert.deepEqual(saved.readOnlyWorkspaceRoots, roots)
  state.startEdit()
  state.removeReadOnlyFolder(roots[0])
  state.cancelEdit()
  state.startEdit()
  assert.deepEqual(state.draft.readOnlyWorkspaceRoots, roots)
  for (const path of roots) state.removeReadOnlyFolder(path)
  await state.saveDraft()
  assert.deepEqual(saved.readOnlyWorkspaceRoots, [])
})

test('a folder picker returning after cancellation cannot change another schedule', async t => {
  const fixture = rendererFixture(t)
  let finishPick
  fixture.window.electronAPI = {
    pickFolderWorkspace: () => new Promise(resolve => { finishPick = resolve })
  }
  const { state } = fixture.mount(Panel)
  await flush()
  state.startAdd()
  const picking = state.addReadOnlyFolders()
  state.cancelEdit()
  state.startAdd()
  finishPick({ canceled: false, rootPath: '/other' })
  await picking
  assert.deepEqual(state.draft.readOnlyWorkspaceRoots, [])
})

test('local task storage preserves absolute selections before Rust migration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'schedule-folders-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const service = new ScheduledTaskService({ store: new ScheduledTaskStore(dir), aiEngine: {} })
  const roots = [join(dir, 'repo'), join(dir, 'other ')]
  const work = join(dir, 'output')
  service.saveTask({
    id: 'report', title: 'Report', prompt: 'Show changes', enabled: false,
    schedule: { kind: 'daily', timeOfDay: '09:00' }, workspaceRoot: work,
    readOnlyWorkspaceRoots: [...roots, roots[0], roots[0] + '/', roots[0] + '/..', '../outside', '', null]
  })
  const [task] = new ScheduledTaskStore(dir).getTasks()
  assert.deepEqual(task.readOnlyWorkspaceRoots, roots)
  assert.equal(task.workspaceRoot, work)
  for (const workspaceRoot of [dir, roots[0], join(roots[0], 'sub'), join(dir, '.ssh'), '../other']) {
    assert.throws(() => service.saveTask({ ...task, workspaceRoot }))
  }
  service.saveTask({ ...task, readOnlyWorkspaceRoots: [], workspaceRoot: null })
  assert.deepEqual(new ScheduledTaskStore(dir).getTasks()[0].readOnlyWorkspaceRoots, [])
  assert.equal(new ScheduledTaskStore(dir).getTasks()[0].workspaceRoot, null)
})
