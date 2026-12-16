import assert from 'node:assert/strict'
import test from 'node:test'
import { getCurrentInstance, h } from 'vue'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { cleanupSharedChatPanelResources, sharedChatPanelState } from '../src/renderer/components/chat/panel/shared-state.ts'
import { registerWorkspaceTab } from '../src/renderer/components/workspace/tab-registry.ts'
import {
  applyFolderWorkspaceState, buildCurrentFolderWorkspaceState, getActiveWorkspaceTab,
  resetWorkspaceState, setWorkspaceAdditionalRoots, workspaceStore
} from '../src/renderer/components/workspace/workspace-store.ts'

const panel = await loadSetupComponent(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url))
const diffTab = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/CodingDiffTab.vue', import.meta.url))
registerWorkspaceTab({ kind: 'folder', singleton: true })
registerWorkspaceTab({ kind: 'document', singleton: false })

test('opening a diff uses the chat folder preview across roots and preserves document fallback', async t => {
  t.after(() => {
    sharedChatPanelState.codingDiffByConversation.delete('diff')
    cleanupSharedChatPanelResources()
    resetWorkspaceState()
  })
  const view = rendererFixture(t)
  view.window.electronAPI = {
    listConversations: async () => [],
    listAgents: async () => [],
    listAgentGroups: async () => [],
    listChannelBindings: async () => [],
    listLongTermGoals: async () => [],
    setOnlineGroupViewed: () => {}
  }
  let diff
  const child = {
    ...diffTab,
    render () {
      diff = getCurrentInstance().setupState
      return null
    }
  }
  const { state } = view.mount({ ...panel, render: () => h(child, { conversationId: 'diff' }) }, { visible: true })
  state.newConversation()
  await flush()
  const open = async filePath => {
    sharedChatPanelState.codingDiffByConversation.set('diff', { files: [{ filePath, changes: [] }] })
    await diff.openActiveFile()
  }
  await open('src/no-root.ts')
  assert.equal(diff.activeFilePath, '')
  applyFolderWorkspaceState({ rootPath: '/web', rootName: 'Web' })
  setWorkspaceAdditionalRoots(['/api', '/web/lib'])
  for (const [path, root] of [['/api/src/a.rs', '/api'], ['/web/lib/src/a.rs', '/web/lib'], ['./src/a.rs', undefined]]) {
    await open(path)
    assert.equal(getActiveWorkspaceTab().kind, 'folder')
    const folder = buildCurrentFolderWorkspaceState()
    assert.equal(folder.rootPath, '/web')
    assert.equal(folder.activeRootPath, root)
    assert.equal(folder.activeFilePath, 'src/a.rs')
  }
  assert.equal(workspaceStore.tabs.value.length, 1)
  await state.openChatDocument('/web-external/main.ts')
  assert.equal(getActiveWorkspaceTab().kind, 'folder')
  for (const path of ['/api/README.MD', '/web/diagram.png', '/web-external/main.ts']) {
    await open(path)
    assert.equal(getActiveWorkspaceTab().kind, 'document')
    assert.equal(getActiveWorkspaceTab().state.filePath, path)
  }
  view.window.electronAPI.getProjectWorkspaceRoot = async id => ({ rootPath: '/managed/' + id, rootName: 'App' })
  view.window.electronAPI.saveConversation = async record => ({ summary: record })
  await state.startProjectConversation('app', 'App')
  await open('src/view.ts')
  assert.equal(getActiveWorkspaceTab().kind, 'folder')
  assert.equal(buildCurrentFolderWorkspaceState().rootPath, '/managed/app')
  assert.equal(buildCurrentFolderWorkspaceState().activeFilePath, 'src/view.ts')
})

test('large diffs retain every line and copied text uses the displayed rows', t => {
  const { state } = rendererFixture(t).mount(diffTab, { conversationId: 'diff' })
  const after = 'new\n'.repeat(150_000)
  const change = state.toChangeView({ operation: 'create', before: '', after }, 0)
  assert.equal(change.rows.at(-1).newNumber, 150_000)
  assert.equal(change.numberWidth, '6ch')
  const edit = state.toChangeView({ operation: 'edit', before: 'one\ntwo', after: 'one\nthree', startByte: 4, endByte: 7 }, 0)
  assert.equal(state.buildDiffText('a.ts', [edit]), 'a.ts\n\n# edit 4–7\n one\n-two\n+three')
})
