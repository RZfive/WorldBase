import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import {
  applyWorkspaceControlToSnapshot,
  applyFolderWorkspaceState,
  applyWorkspaceState,
  assertWorkspaceTabCanAutoClose,
  buildCurrentWorkspaceState,
  buildActiveCodeViewContext,
  buildCurrentFolderWorkspaceState,
  buildWorkspaceTabSummaries,
  buildWorkspaceTabSummary,
  ensureWorkspaceTab,
  findWorkspaceTabs,
  folderDocumentReference,
  hasDirtyWorkspaceTabs,
  hydrateWorkspaceSnapshot,
  isWorkspaceTabDirty,
  openWorkspaceTabInSnapshot,
  parkSideChatTabs,
  restoreSideChatTabs,
  removeWorkspaceTab,
  resetWorkspaceState,
  setWorkspaceAdditionalRoots,
  setWorkspaceTabDirty,
  workspaceBrowserSurfaces,
  workspaceStore
} from '../src/renderer/components/workspace/workspace-store.ts'
import { ref } from 'vue'
import { provideSubagentWorkspace, subagentReader } from '../src/renderer/components/workspace/subagent-workspace.ts'
import { openOfficeSession } from '../src/renderer/components/workspace/tabs/office-session.ts'
import {
  listUserAddableWorkspaceTabDefinitions,
  registerWorkspaceTab
} from '../src/renderer/components/workspace/tab-registry.ts'
import { createCanvasWorkspaces } from '../src/renderer/plugins/canvas-workspace-state.ts'
import { canvasWorkspaceId } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'

// Minimal stand-ins for the built-in multi-instance kinds: the production
// matchers (tab-registry-entries) pull in .vue components, so the tests
// register equivalent match rules inline — normalizeUrlKey-style for browser
// and exact-cwd for terminal.
const normalizeUrlKey = (url = '') => {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`.toLowerCase()
  } catch {
    return url.trim().toLowerCase()
  }
}

registerWorkspaceTab({
  kind: 'browser',
  titleKey: 'test.browser',
  icon: '🌐',
  singleton: false,
  minWidth: 0,
  maxWidth: 0,
  defaultWidth: 0,
  component: null,
  matches: (tab, payload) =>
    normalizeUrlKey(tab.state?.url) === normalizeUrlKey(payload.url)
})

registerWorkspaceTab({
  kind: 'terminal',
  titleKey: 'test.terminal',
  icon: '>_',
  singleton: false,
  minWidth: 0,
  maxWidth: 0,
  defaultWidth: 0,
  component: null,
  matches: (tab, payload) =>
    String(tab.state?.cwd || '').replace(/\/+$/, '') === String(payload.cwd || '').replace(/\/+$/, '')
})

registerWorkspaceTab({
  kind: 'folder',
  titleKey: 'test.folder',
  icon: '📁',
  singleton: true,
  minWidth: 0,
  maxWidth: 0,
  defaultWidth: 0,
  component: null
})

registerWorkspaceTab({
  kind: 'document',
  titleKey: 'test.document',
  icon: '📄',
  singleton: false,
  minWidth: 0,
  maxWidth: 0,
  defaultWidth: 0,
  component: null,
  matches: (tab, payload) =>
    String(tab.state?.filePath || '').trim().replace(/\//g, '\\').toLowerCase()
      === String(payload.filePath || '').trim().replace(/\//g, '\\').toLowerCase()
})

registerWorkspaceTab({
  kind: 'project',
  titleKey: 'test.project',
  icon: 'project',
  singleton: false,
  minWidth: 0,
  maxWidth: 0,
  defaultWidth: 0,
  component: null
})

registerWorkspaceTab({
  kind: 'coding-diff',
  titleKey: 'test.codingDiff',
  icon: 'diff',
  singleton: false,
  userAddable: false,
  minWidth: 0,
  maxWidth: 0,
  defaultWidth: 0,
  component: null
})

const builtinDefinitionsSource = readFileSync(
  new URL('../src/renderer/components/workspace/tab-registry-entries.ts', import.meta.url),
  'utf8'
)

function builtinDefinitionBlock (kind) {
  const escaped = kind.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`kind: '${escaped}'([\\s\\S]*?)\\n  \\}\\)`).exec(builtinDefinitionsSource)?.[1] ?? ''
}

/** Restores the module-singleton store between tests. */
function resetStore (tabs) {
  workspaceStore.tabs.value = tabs
  workspaceStore.activeTabId.value = tabs[tabs.length - 1]?.id ?? null
  workspaceStore.visible.value = false
}

const browserTabA = { id: 'browser-a', kind: 'browser', title: 'Docs', state: { url: 'https://example.com/docs' } }
const browserTabB = { id: 'browser-b', kind: 'browser', state: { url: 'https://example.com/search?q=ai' } }
const terminalTab = { id: 'terminal-1', kind: 'terminal', state: { cwd: '/repo', sessionId: 's1' } }

test('buildWorkspaceTabSummaries exposes identity, live title and key bindings', () => {
  resetStore([browserTabA, terminalTab])

  assert.deepEqual(buildWorkspaceTabSummaries(), [
    { id: 'browser-a', kind: 'browser', title: 'Docs', active: false, url: 'https://example.com/docs' },
    { id: 'terminal-1', kind: 'terminal', title: 'terminal', active: true, cwd: '/repo' }
  ])
})

test('buildWorkspaceTabSummary marks the active tab', () => {
  resetStore([browserTabA, browserTabB])
  workspaceStore.activeTabId.value = 'browser-b'
  assert.equal(buildWorkspaceTabSummary(browserTabA).active, false)
  assert.equal(buildWorkspaceTabSummary(browserTabB).active, true)
})

test('findWorkspaceTabs matches multi-instance tabs by kind and payload', () => {
  resetStore([browserTabA, browserTabB, terminalTab])

  // Kind alone returns every tab of the kind.
  assert.deepEqual(
    findWorkspaceTabs('browser').map(tab => tab.id),
    ['browser-a', 'browser-b']
  )
  // Payload reuses the open-dedupe match rule (URL normalization).
  assert.deepEqual(findWorkspaceTabs('browser', { url: 'https://example.com/docs/' }).map(tab => tab.id), ['browser-a'])
  assert.deepEqual(findWorkspaceTabs('terminal', { cwd: '/repo' }).map(tab => tab.id), ['terminal-1'])
  // No match fields at all.
  assert.deepEqual(findWorkspaceTabs(undefined).length, 3)
  // Unknown kind never matches.
  assert.deepEqual(findWorkspaceTabs('project'), [])
  // Matched kind, unmatched payload.
  assert.deepEqual(findWorkspaceTabs('browser', { url: 'https://other.example' }), [])
})

test('findWorkspaceTabs returns the whole strip when no kind is given', () => {
  resetStore([browserTabA, terminalTab])
  assert.deepEqual(
    findWorkspaceTabs().map(tab => tab.id),
    ['browser-a', 'terminal-1']
  )
})

test('canvas workspaces scope targets, popup ownership and tab lifecycle apart from chat', () => {
  const workspaces = createCanvasWorkspaces()
  const research = canvasWorkspaceId('research')
  const story = canvasWorkspaceId('story')
  workspaces.register(research)
  workspaces.register(story)
  const ref = workspaces.open(research, 'browser', { url: 'https://example.com/reference' })
  const preview = workspaces.open(story, 'browser', { url: 'https://example.com/reference' })
  assert.notEqual(ref.id, preview.id)
  workspaces.browserSurfaces.set(ref.id, { kind: 'browser', handle: { getWebContentsId: () => 11 } })
  workspaceBrowserSurfaces.set(browserTabA.id, { kind: 'browser', handle: { getWebContentsId: () => 22 } })
  assert.equal(workspaces.popupOwner(11), research)
  assert.equal(workspaces.popupOwner(22), null)
  assert.equal(workspaces.pageTab(story, ref.id), undefined)
  assert.equal(workspaces.pageTab(story, browserTabA.id), undefined)
  assert.equal(workspaceBrowserSurfaces.has(ref.id), false)
  assert.deepEqual(workspaces.control(story, { action: 'list' }).result.tabs.map(tab => tab.id), [preview.id])
  assert.throws(() => workspaces.control(story, { action: 'activate', tabId: ref.id }), /No matching workspace tab/)

  const document = workspaces.open(research, 'document', { filePath: '/tmp/reference.md' })
  assert.equal(workspaces.pageTab(research), undefined, 'the active document cannot route to a browser')
  assert.equal(workspaces.pageTab(research, ref.id)?.id, ref.id, 'an explicitly targeted tab must still resolve')
  workspaces.control(research, { action: 'close', tabId: document.id })
  assert.equal(workspaces.pageTab(research)?.id, ref.id)
  resetWorkspaceState()
  assert.equal(workspaces.popupOwner(11), research, 'resetting chat cannot remove a canvas surface')
  assert.equal(workspaces.control(research, { action: 'close', tabId: ref.id }).closed.id, ref.id)
  assert.equal(workspaces.popupOwner(11), null)
  assert.equal(workspaces.get(research).visible, false)
  workspaces.remove(research)
  assert.equal(workspaces.open(research, 'browser', { url: 'https://example.com/late' }), undefined)
  assert.equal(workspaces.pageTab(story)?.id, preview.id)
})

// ---------------------------------------------------------------------------
// Background conversation snapshots: AI requests for a conversation that is
// not displayed must mutate only that conversation's stored snapshot.
// ---------------------------------------------------------------------------

test('openWorkspaceTabInSnapshot dedupes by the kind match rule and activates', () => {
  const state = { tabs: [{ id: 'browser-a', kind: 'browser', state: { url: 'https://example.com/docs' } }], activeTabId: 'browser-a' }

  openWorkspaceTabInSnapshot(state, 'browser', { url: 'https://example.com/docs/' })
  assert.deepEqual(state.tabs.map(tab => tab.id), ['browser-a'])
  assert.equal(state.activeTabId, 'browser-a')
  assert.equal(state.tabs[0].state.url, 'https://example.com/docs/')

  openWorkspaceTabInSnapshot(state, 'browser', { url: 'https://example.com/other' })
  assert.equal(state.tabs.length, 2)
  assert.equal(state.activeTabId, state.tabs[1].id)
  // Documents show their file name as the tab title, like the live open path.
  openWorkspaceTabInSnapshot(state, 'document', { filePath: '/tmp/report.docx' })
  assert.equal(state.tabs[2].title, 'report.docx')
})

test('openWorkspaceTabInSnapshot binds the folder entry and keeps it singleton', () => {
  const state = {}

  openWorkspaceTabInSnapshot(state, 'folder', { rootPath: '/repo', rootName: 'repo', activeFilePath: 'src/a.ts' })
  assert.equal(state.tabs.length, 1)
  assert.equal(state.tabs[0].kind, 'folder')
  assert.deepEqual(state.tabs[0].state, { rootPath: '/repo', rootName: 'repo', activeFilePath: 'src/a.ts' })
  assert.equal(state.activeTabId, state.tabs[0].id)

  openWorkspaceTabInSnapshot(state, 'folder', { rootPath: '/other', activeFilePath: 'b.ts' })
  assert.equal(state.tabs.length, 1)
  assert.equal(state.tabs[0].state.rootPath, '/other')
  assert.equal(state.tabs[0].state.activeFilePath, 'b.ts')
  assert.equal(state.tabs[0].state.rootName, 'other')
})

test('applyWorkspaceControlToSnapshot lists summaries with active flags', () => {
  const state = {
    tabs: [
      { id: 'browser-a', kind: 'browser', title: 'Docs', state: { url: 'https://example.com/docs' } },
      { id: 'terminal-1', kind: 'terminal', state: { cwd: '/repo' } }
    ],
    activeTabId: 'terminal-1'
  }

  const { result } = applyWorkspaceControlToSnapshot(state, { action: 'list' })
  assert.deepEqual(result.tabs, [
    { id: 'browser-a', kind: 'browser', title: 'Docs', active: false, url: 'https://example.com/docs' },
    { id: 'terminal-1', kind: 'terminal', title: 'terminal', active: true, cwd: '/repo' }
  ])
})

test('applyWorkspaceControlToSnapshot activates and closes through stored tabs only', () => {
  const state = {
    tabs: [
      { id: 'browser-a', kind: 'browser', state: { url: 'https://example.com/docs' } },
      { id: 'browser-b', kind: 'browser', state: { url: 'https://example.com/search' } }
    ],
    activeTabId: 'browser-b'
  }

  const activated = applyWorkspaceControlToSnapshot(state, { action: 'activate', tabId: 'browser-a' })
  assert.equal(state.activeTabId, 'browser-a')
  assert.equal(activated.result.tab.id, 'browser-a')

  const closed = applyWorkspaceControlToSnapshot(state, { action: 'close', kind: 'browser', url: 'https://example.com/search' })
  assert.deepEqual(state.tabs.map(tab => tab.id), ['browser-a'])
  assert.equal(closed.result.tab.id, 'browser-b')

  const emptied = applyWorkspaceControlToSnapshot(state, { action: 'close', tabId: 'browser-a' })
  assert.equal(emptied.state, undefined)
  assert.deepEqual(emptied.result.tabs, [])
})

test('applyWorkspaceControlToSnapshot reports missing targets like the live path', () => {
  assert.throws(
    () => applyWorkspaceControlToSnapshot({ tabs: [], activeTabId: null }, { action: 'activate', kind: 'browser' }),
    /No matching workspace tab/
  )
  assert.throws(
    () => applyWorkspaceControlToSnapshot(undefined, { action: 'close', kind: 'terminal' }),
    /No matching workspace tab/
  )
  // A list over an empty snapshot stays a clean empty answer.
  const { result } = applyWorkspaceControlToSnapshot(undefined, { action: 'list' })
  assert.deepEqual(result.tabs, [])
})

test('hydrateWorkspaceSnapshot seeds from legacy mirrors and leaves live tabs alone', () => {
  const folderOnly = hydrateWorkspaceSnapshot(undefined, {
    folderWorkspace: { rootPath: '/repo', rootName: '' },
    documentWorkspace: { documents: [{ filePath: '/tmp/a.docx', fileName: 'a.docx' }], activeFilePath: '/tmp/a.docx' }
  })
  assert.deepEqual(folderOnly.tabs.map(tab => tab.kind), ['folder', 'document'])
  assert.equal(folderOnly.tabs[0].state.rootPath, '/repo')
  assert.equal(folderOnly.tabs[0].state.rootName, 'repo')
  // The legacy active document wins the restored active tab.
  assert.equal(folderOnly.activeTabId, folderOnly.tabs[1].id)

  const untouched = hydrateWorkspaceSnapshot(
    { tabs: [{ id: 'browser-a', kind: 'browser', state: { url: 'https://example.com' } }], activeTabId: 'browser-a' },
    { folderWorkspace: { rootPath: '/stale', rootName: 'stale' } }
  )
  assert.deepEqual(untouched.tabs.map(tab => tab.id), ['browser-a'])
})

test('side chats are repeatable, numbered and private to the main chat window', async t => {
  const view = rendererFixture(t)
  t.after(resetWorkspaceState)
  const block = builtinDefinitionBlock('side-chat')
  assert.match(block, /singleton:\s*false/)
  assert.match(block, /onClose:\s*disposeSideChat/)
  registerWorkspaceTab({ kind: 'side-chat', singleton: false, titleKey: 'chatUi.workspaceTabSideChat' })
  resetStore([])
  const opened = Array.from({ length: 64 }, () => ensureWorkspaceTab('side-chat').tab)
  assert.equal(new Set(opened.map(tab => tab.id)).size, 64)
  assert.equal(buildCurrentWorkspaceState(), undefined)
  removeWorkspaceTab(opened[0].id)
  const next = ensureWorkspaceTab('side-chat').tab
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/WorkspacePanel.vue', import.meta.url))
  const { state, props } = view.mount(component, { tabs: workspaceStore.tabs.value, visible: false, isolated: false })
  assert.match(state.getTabLabel(opened[1]), / 2$/)
  assert.match(state.getTabLabel(next), / 65$/)
  assert.ok(state.addableDefinitions.some(item => item.kind === 'side-chat'))
  props.isolated = true
  assert.ok(!state.addableDefinitions.some(item => item.kind === 'side-chat'))

  workspaceStore.tabs.value.unshift(browserTabA)
  const snapshot = buildCurrentWorkspaceState()
  assert.deepEqual(snapshot.tabs, [browserTabA])
  assert.equal(snapshot.activeTabId, null)
  assert.deepEqual(findWorkspaceTabs('side-chat'), [])
  assert.deepEqual(buildWorkspaceTabSummaries().map(tab => tab.kind), ['browser'])
  openWorkspaceTabInSnapshot(snapshot, 'side-chat')
  assert.deepEqual(snapshot.tabs, [browserTabA])
  applyWorkspaceState({ tabs: [next, browserTabA], activeTabId: next.id })
  assert.deepEqual(workspaceStore.tabs.value, [browserTabA])
})

test('subagents stay in an ephemeral workspace tab without taking focus from another tool', async t => {
  const view = rendererFixture(t)
  t.after(resetWorkspaceState)
  const block = builtinDefinitionBlock('subagents')
  assert.match(block, /singleton:\s*true/)
  assert.match(block, /userAddable:\s*false/)
  registerWorkspaceTab({ kind: 'subagents', singleton: true, userAddable: false, titleKey: 'chatUi.subagents.title' })
  const source = ref([])
  const drafts = []
  resetStore([browserTabA])
  const { state } = view.mount({
    setup () {
      return provideSubagentWorkspace(() => source.value, (...args) => drafts.push(args), () => workspaceStore.visible.value)
    },
    render: () => null
  }, {})
  source.value = [{
    id: 'side', sessionId: 's', messages: [{ role: 'assistant', toolRuns: [{
      name: 'spawn_subagents', id: 'start', status: 'running', subagents: [{ taskId: 't', status: 'running', index: 0 }]
    }] }]
  }]
  await flush()
  assert.equal(state.summary.active, 1)
  assert.equal(state.focusRequest, null)
  state.focusTask('t', true)
  assert.deepEqual(
    [state.focusRequest.taskId, state.focusRequest.keyboard],
    ['t', true]
  )
  assert.equal(workspaceStore.visible.value, false)
  assert.deepEqual(workspaceStore.tabs.value, [browserTabA])
  workspaceStore.visible.value = true
  await flush()
  assert.deepEqual(workspaceStore.tabs.value.map(tab => tab.kind), ['browser', 'subagents'])
  assert.equal(workspaceStore.activeTabId.value, browserTabA.id)
  const { tab, created } = ensureWorkspaceTab('subagents')
  assert.equal(created, false)
  assert.equal(state.entryVisible, true)
  assert.deepEqual(buildWorkspaceTabSummaries().map(t => t.id), [browserTabA.id])
  const saved = buildCurrentWorkspaceState()
  openWorkspaceTabInSnapshot(saved, 'subagents')
  assert.deepEqual(saved.tabs, [browserTabA])
  assert.equal(saved.activeTabId, null)
  subagentReader(tab).query = 'private search'
  const parked = parkSideChatTabs()
  applyWorkspaceState({ tabs: [tab, browserTabA], activeTabId: tab.id })
  assert.deepEqual(workspaceStore.tabs.value, [browserTabA])
  restoreSideChatTabs(parked)
  assert.equal(workspaceStore.activeTabId.value, tab.id)
  assert.equal(subagentReader(workspaceStore.tabs.value[1]).query, 'private search')
  state.draft('side', 'retry', 'draft')
  source.value = []
  await flush()
  state.draft('side', 'retry', 'late')
  assert.deepEqual(drafts, [['side', 'retry', 'draft']])
  assert.deepEqual(workspaceStore.tabs.value, [browserTabA])
  assert.equal(subagentReader(ensureWorkspaceTab('subagents').tab).query, '')
})

test('system-managed coding tabs are excluded from the add-tab menu', () => {
  const addableKinds = listUserAddableWorkspaceTabDefinitions().map(definition => definition.kind)

  for (const kind of ['folder', 'document', 'browser', 'terminal', 'project']) {
    assert.ok(addableKinds.includes(kind), `${kind} should remain user-addable`)
  }
  for (const kind of ['coding', 'coding-diff']) {
    assert.ok(!addableKinds.includes(kind), `${kind} should not be user-addable`)
  }
})

test('coding status stays in the header and coding diffs stay system-managed', () => {
  assert.equal(builtinDefinitionBlock('coding'), '')
  assert.match(builtinDefinitionBlock('coding-diff'), /userAddable:\s*false/)
  for (const kind of ['folder', 'document', 'browser', 'terminal', 'project']) {
    const block = builtinDefinitionBlock(kind)
    assert.ok(block, `missing built-in ${kind} registration`)
    assert.doesNotMatch(block, /userAddable:\s*false/)
  }
})

test('folder documents map only listed Office and PDF files to local paths', () => {
  for (const ext of ['docx', 'XLSX', 'PptX', 'doc', 'xls', 'ppt', 'PDF']) {
    const name = '预算 Q2.' + ext
    const entry = { type: 'file', kind: 'binary', name, path: '方案/' + name }
    assert.deepEqual(folderDocumentReference('/users/me/', entry), { fileName: name, filePath: '/users/me/方案/' + name })
    assert.equal(folderDocumentReference('D:\\My Files', entry).filePath, 'D:\\My Files\\方案\\' + name)
    assert.equal(folderDocumentReference('\\\\server\\share', entry).filePath, '\\\\server\\share\\方案\\' + name)
    for (const path of ['../' + name, '/' + name, 'a\\..\\' + name, 'C:/' + name, 'other.' + ext]) {
      assert.equal(folderDocumentReference('/root', { ...entry, path }), null)
    }
    assert.equal(folderDocumentReference('/root', { ...entry, type: 'directory' }), null)
  }
  for (const name of ['archive.zip', '~$budget.xlsx', 'image.png', 'test.md']) {
    assert.equal(folderDocumentReference('/root', { name, path: name, type: 'file', kind: 'binary' }), null)
  }
})

test('folder workbench opens a document only on request, keeping automatic and isolated views local', async t => {
  const environment = rendererFixture(t)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue', import.meta.url))
  const opened = []
  const file = { name: 'plan.docx', path: 'plan.docx', type: 'file', kind: 'binary' }
  environment.window.electronAPI = {
    listFolderWorkspaceFiles: async () => ({ rootPath: '/home/dev/doc', rootName: 'doc', entries: [file] }),
    readFolderWorkspaceFile: () => assert.fail('Binary files should never reach the code reader')
  }
  const props = { rootPath: '~/doc', tab: { id: 'files', kind: 'folder' }, onOpenDocument: doc => opened.push(doc) }
  const { state } = environment.mount(component, props)
  await state.loadWorkspaceTree()
  assert.equal(state.isTreeExpanded, true)
  assert.equal(state.suggestedDocument, null)
  await state.loadWorkspaceTree(file.path)
  assert.equal(opened.length, 0)
  assert.equal(state.fileError, '')
  assert.equal(state.suggestedDocument.path, file.path)
  await state.openSearchResult(file)
  assert.deepEqual(opened, [{ filePath: '/home/dev/doc/plan.docx', fileName: file.name }])
  const isolated = environment.mount(component, { ...props, trackChatContext: false })
  await isolated.state.loadWorkspaceTree()
  await isolated.state.openFile(file)
  assert.equal(opened.length, 1)
})

test('restoring a conversation preserves the folder tab, active file, strip order and selected tab', t => {
  rendererFixture(t)
  t.after(resetWorkspaceState)
  const folder = { id: 'files', kind: 'folder', state: { rootPath: '/repo', rootName: 'repo', activeFilePath: 'src/demo.ts' } }
  const tabs = [browserTabA, folder, { id: 'sheet', kind: 'document', state: { filePath: '/repo/data.xlsx' } }]
  applyWorkspaceState({ tabs, activeTabId: folder.id })
  const snapshot = buildCurrentWorkspaceState()
  resetWorkspaceState()
  applyWorkspaceState(snapshot)
  assert.deepEqual(workspaceStore.tabs.value.map(tab => tab.id), tabs.map(tab => tab.id))
  assert.equal(workspaceStore.activeTabId.value, folder.id)
  assert.equal(workspaceStore.tabs.value[1].title, 'demo.ts')
  assert.deepEqual(buildCurrentWorkspaceState().tabs[1], folder)
})

test('switching folder previews keeps the primary binding and selection references point to the displayed file', async t => {
  const view = rendererFixture(t)
  t.after(resetWorkspaceState)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue', import.meta.url))
  const file = { name: 'index.ts', path: 'src/index.ts', type: 'file', kind: 'code' }
  const reads = []
  view.window.electronAPI = {
    listFolderWorkspaceFiles: async rootPath => ({ rootPath, rootName: rootPath.slice(1), entries: [file] }),
    readFolderWorkspaceFile: async (rootPath, filePath) => {
      reads.push([rootPath, filePath])
      return { rootPath, filePath, fileName: file.name, content: rootPath, kind: 'code', lineCount: 1, truncated: false }
    }
  }
  const root = { rootPath: '/web', rootName: 'Web', activeFilePath: file.path }
  const tab = { id: 'code', kind: 'folder', state: root }
  applyWorkspaceState({ tabs: [tab] })
  setWorkspaceAdditionalRoots(['/api'])
  const { state, props } = view.mount(component, {
    tab, ...root, additionalRoots: ['/api'],
    onUpdateWorkspace (folder) {
      applyFolderWorkspaceState(folder)
      props.activeRootPath = folder.activeRootPath
      props.activeFilePath = folder.activeFilePath
    }
  })
  await state.handleTabActivated()
  state.switchPreviewFolder('/unrelated')
  assert.equal(workspaceStore.folderActiveRootPath.value, null)
  state.switchPreviewFolder('/api')
  await flush()
  assert.deepEqual(reads, [['/web', file.path]], 'a new root must not open a namesake file')
  assert.equal(buildActiveCodeViewContext(), null)
  assert.equal(state.selectedFile, null)
  await state.openFile(file)
  await flush()
  assert.deepEqual(reads, [['/web', file.path], ['/api', file.path]])
  assert.equal(buildActiveCodeViewContext().rootPath, '/api')
  assert.equal(buildCurrentFolderWorkspaceState().rootPath, '/web')
  state.selectCodeLine(1)
  assert.equal(state.buildCodeSelectionTag(), '[[code:/api/src/index.ts#L1]]')
  const snapshot = buildCurrentWorkspaceState()
  assert.equal(snapshot.tabs[0].state.activeRootPath, '/api')
  state.switchPreviewFolder('/web')
  await flush()
  assert.equal(state.selectedFile, null)
  assert.equal(buildActiveCodeViewContext(), null)
  assert.deepEqual(reads, [['/web', file.path], ['/api', file.path]])
  resetWorkspaceState()
  applyWorkspaceState(snapshot)
  assert.equal(workspaceStore.folderRootPath.value, '/web')
  assert.equal(workspaceStore.folderActiveRootPath.value, null)
  assert.equal(workspaceStore.folderActiveFilePath.value, null, 'a removed folder cannot reopen a namesake file in the primary')
})

test('dirty markers survive a conversation switch and guard both foreground and background automation', t => {
  const first = { id: 'doc-1', kind: 'document', state: { filePath: '/one.docx' } }
  const second = { ...first, id: 'doc-2' }
  t.after(() => {
    setWorkspaceTabDirty(first.id, false)
    setWorkspaceTabDirty(second.id, false)
    resetWorkspaceState()
  })
  setWorkspaceTabDirty(first.id, true)
  assert.throws(() => assertWorkspaceTabCanAutoClose(first.id), /unsaved changes/)
  resetWorkspaceState()
  const snapshot = { tabs: [first], activeTabId: first.id }
  const request = { action: 'close', kind: 'document', filePath: first.state.filePath }
  assert.throws(() => applyWorkspaceControlToSnapshot(snapshot, request), /unsaved changes/)
  assert.deepEqual(snapshot.tabs, [first])
  resetStore([second])
  const editor = openOfficeSession(second.id, 'file-sha')
  setWorkspaceTabDirty(second.id, true)
  removeWorkspaceTab(second.id)
  editor.suspend(new Map([['B3', { text: 'discarded' }]]))
  assert.equal(openOfficeSession(second.id, 'file-sha').initial.size, 0)
  assert.equal(isWorkspaceTabDirty(second.id), false)
  assert.equal(isWorkspaceTabDirty(first.id), true)
  setWorkspaceTabDirty(first.id, false)
  assert.equal(hasDirtyWorkspaceTabs(), false)
  assert.equal(applyWorkspaceControlToSnapshot(snapshot, request).state, undefined)
})

test('project tab labels pick up the sidebar name when the catalog loads and retain explicit titles', async t => {
  const environment = rendererFixture(t)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/WorkspacePanel.vue', import.meta.url))
  const tab = { id: 'app', kind: 'project', title: 'proj_disk_01', state: { projectId: 'proj_disk_01' } }
  const { state, props } = environment.mount(component, { visible: false, tabs: [tab] })
  assert.equal(state.getTabLabel(tab), 'proj_disk_01')
  props.projectLabels = new Map([['proj_disk_01', '磁盘管家']])
  assert.equal(state.getTabLabel(tab), '磁盘管家')
  assert.equal(state.switcherItems[0].title, '磁盘管家')
  assert.equal(state.getTabLabel({ ...tab, title: '自定义标题' }), '自定义标题')
})

test('workspace switcher filters paths, cancels a whole batch and reopens only local documents in the same conversation', async t => {
  const environment = rendererFixture(t)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/WorkspacePanel.vue', import.meta.url))
  const tabs = ['a', 'b', 'c'].map(id => ({ id, kind: 'document', title: 'report.docx', state: { fileName: 'report.docx', filePath: '/' + id + '/report.docx' } }))
  tabs.push({ id: 'memo', kind: 'document', state: { ephemeral: true, documentId: 'memo' } }, browserTabA)
  const closed = []
  const activated = []
  const opened = []
  const { state, props } = environment.mount(component, {
    tabs, activeTabId: 'a', visible: false, conversationId: 'first',
    onCloseTab: id => closed.push(id), onActivateTab: id => activated.push(id),
    onAddTab: (kind, doc) => opened.push([kind, doc])
  })
  setWorkspaceTabDirty('b', true)
  setWorkspaceTabDirty('c', true)
  t.after(() => { setWorkspaceTabDirty('b', false); setWorkspaceTabDirty('c', false) })
  state.openSwitcher()
  state.switcherQuery = '/C/'
  await flush()
  assert.deepEqual(state.switcherItems.map(item => item.id), ['c'])
  state.onSwitcherKeydown({ key: 'Enter', isComposing: true })
  assert.deepEqual(activated, [])
  state.onSwitcherKeydown({ key: 'Enter', preventDefault () {} })
  assert.deepEqual(activated, ['c'])
  let prompts = 0
  environment.window.confirm = () => { prompts++; return false }
  state.tabContextMenu = { tab: tabs[0] }
  state.handleContextCloseOtherTabs()
  assert.equal(prompts, 1)
  assert.deepEqual(closed, [])
  assert.equal(state.recentDocuments.length, 0)
  environment.window.confirm = () => { prompts++; return true }
  state.tabContextMenu = { tab: tabs[0] }
  state.handleContextCloseTabsToRight()
  assert.equal(prompts, 2)
  assert.deepEqual(closed, ['b', 'c', 'memo', browserTabA.id])
  props.tabs = tabs.slice(0, 1)
  assert.deepEqual(state.switcherItems.map(item => item.detail), ['/a/report.docx', '/c/report.docx', '/b/report.docx'])
  state.selectSwitcherItem(1)
  assert.deepEqual(opened, [['document', tabs[2].state]])
  props.conversationId = 'other'
  await flush()
  assert.deepEqual(state.recentDocuments, [])
})

test('conversation workspace restores the preferred split independent of the current viewport', t => {
  t.after(resetWorkspaceState)
  const tabs = [{ id: 'split', kind: 'browser', state: { url: 'https://example.test/' } }]
  for (const [saved, expected] of [[732.3, 732], [980, 980], [1800, 1800], [216, 300], [undefined, 480], [Infinity, 480], [-5, 480]]) {
    applyWorkspaceState({ tabs, activeTabId: 'split', width: saved })
    assert.equal(buildCurrentWorkspaceState().width, expected)
  }
})

test('large source previews virtualize fixed rows, keep multiline tokens and anchor selection actions while scrolling', async t => {
  const view = rendererFixture(t)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue', import.meta.url))
  const { state } = view.mount(component, { tab: { id: 'code', kind: 'folder' }, trackChatContext: false })
  const lines = Array.from({ length: 100_000 }, (_, index) => 'const value = ' + index)
  lines[0] = '<script setup lang="ts">'
  lines[94] = '/* unchanged'
  lines[96] = '<not-a-tag>'
  lines[97] = '*/'
  lines[99_999] = 'const end = true'
  state.codePreviewRef = { scrollTop: 0, scrollLeft: 0, clientHeight: 440, clientWidth: 400 }
  state.codeSelectionToolbarRef = { offsetWidth: 180, offsetHeight: 34 }
  state.selectedFile = {
    filePath: 'test.vue', language: 'vue', kind: 'code', content: lines.join('\n'), lineCount: lines.length
  }
  const frame = () => {
    state.scheduleVirtualUpdate()
    state.scheduleVirtualUpdate()
    assert.equal(view.frames.size, 1)
    const callbacks = [...view.frames.values()]
    view.frames.clear()
    callbacks.forEach(fn => fn())
  }
  const waitForColor = async (line, pattern) => {
    const html = () => state.renderedRows.find(row => row.number === line)?.html ?? ''
    for (let i = 0; i < 100 && !pattern.test(html()); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.match(html(), pattern)
  }
  await flush()
  assert.equal(state.virtualScrollHeight, lines.length * 22)
  assert.equal(state.renderedRows[0].number, 1)
  assert.ok(state.renderedRows.length < 60)
  state.selectCodeLine(13)
  state.selectCodeLine(10)
  await flush()
  assert.equal(state.buildCodeSelectionTag(), '[[code:test.vue#L10-L13]]')
  assert.ok(parseInt(state.codeSelectionToolbarStyle.top) + 34 <= 9 * 22)
  state.codePreviewRef.scrollLeft = 550
  state.codePreviewRef.scrollTop = 94 * 22
  frame()
  assert.ok(parseInt(state.codeSelectionToolbarStyle.left) >= 550)
  assert.ok(parseInt(state.codeSelectionToolbarStyle.top) >= 94 * 22)
  await waitForColor(97, /<span class="hljs-comment">&lt;not-a-tag&gt;<\/span>/)
  const rows = state.renderedRows
  state.codePreviewRef.scrollLeft = 600
  frame()
  assert.equal(state.renderedRows, rows, 'horizontal scrolling leaves syntax markup alone')
  state.codePreviewRef.scrollTop = state.virtualScrollHeight - state.codePreviewRef.clientHeight
  frame()
  assert.equal(state.renderedRows.at(-1).number, lines.length)
  assert.equal(state.renderedRows.at(-1).top, state.virtualScrollHeight - 22)
  await waitForColor(lines.length, /hljs-keyword/)
  assert.ok(state.renderedRows.length < 60)
  state.selectedFile = { kind: 'code', filePath: 'generated.js', language: 'javascript', content: '<unsafe>'.repeat(2000) }
  await flush()
  assert.equal(state.codePreviewRef.scrollTop, 0)
  assert.equal(state.codePreviewRef.scrollLeft, 0)
  assert.equal(state.renderedRows.length, 1)
  assert.equal(state.renderedRows[0].html, '&lt;unsafe&gt;'.repeat(2000))
  state.selectedFile = { kind: 'text', filePath: 'events.log', content: '\n'.repeat(800_000) + 'last event' }
  await flush()
  assert.ok(state.virtualScrollHeight < 800_001 * 22)
  state.codePreviewRef.scrollTop = state.virtualScrollHeight - state.codePreviewRef.clientHeight
  frame()
  assert.equal(state.renderedRows.at(-1).number, 800_001)
  assert.equal(state.renderedRows.at(-1).html, 'last event')
  assert.equal(state.renderedRows.at(-1).top + 22, state.virtualScrollHeight)
})

test('opening and refreshing a folder never selects a file, including after deletion of the selected file', async t => {
  const view = rendererFixture(t)
  t.after(resetWorkspaceState)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue', import.meta.url))
  const [a, b] = ['a.ts', 'b.ts'].map(path => ({ type: 'file', name: path, path, kind: 'code' }))
  const folder = { rootPath: '/repo', rootName: 'repo' }
  const tab = { id: 'code', kind: 'folder', state: folder }
  applyWorkspaceState({ tabs: [tab] })
  const reads = []
  const saved = []
  let entries = [a]
  let changed
  view.window.electronAPI = {
    onFolderWorkspaceChanged (listener) { changed = listener },
    listFolderWorkspaceFiles: async () => ({ ...folder, entries }),
    readFolderWorkspaceFile: async (rootPath, filePath) => {
      reads.push(filePath)
      return { rootPath, filePath, kind: 'code', lineCount: 1, content: 'hello' }
    }
  }
  const { state, props } = view.mount(component, {
    tab, ...folder,
    onUpdateWorkspace (value) {
      saved.push(value.activeFilePath)
      applyFolderWorkspaceState(value)
      props.activeFilePath = value.activeFilePath
    }
  })
  await state.handleTabActivated()
  assert.equal(state.selectedFile, null)
  assert.equal(state.isTreeExpanded, true)
  state.toggleFileTree()
  entries = [a, b]
  changed({ action: 'created', rootPath: folder.rootPath, filePath: b.path })
  await state.refreshChangedWorkspace()
  assert.equal(state.isTreeExpanded, false, 'a background refresh respects a collapsed tree')
  assert.deepEqual(reads, [])
  assert.deepEqual(saved, [])
  assert.equal(buildActiveCodeViewContext(), null)
  await state.openFile(a)
  await flush()
  assert.equal(buildActiveCodeViewContext().filePath, a.path)
  entries = [b]
  changed({ action: 'deleted', rootPath: folder.rootPath, filePath: a.path })
  await state.refreshChangedWorkspace()
  await flush()
  assert.deepEqual(reads, [a.path])
  assert.deepEqual(saved, [a.path, undefined])
  assert.equal(state.selectedFile, null)
  assert.equal(buildActiveCodeViewContext(), null)
  assert.equal(buildCurrentFolderWorkspaceState().activeFilePath, undefined)
  assert.equal(workspaceStore.tabs.value[0].title, 'repo')
})

test('a cached folder tab follows the latest explicit selection and cannot revive a cleared preview', async t => {
  const view = rendererFixture(t)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue', import.meta.url))
  const entries = ['a.ts', 'b.ts'].map(path => ({ type: 'file', name: path, path, kind: 'code' }))
  const listing = { entries, rootPath: '/repo', rootName: 'repo' }
  const reads = []
  view.window.electronAPI = {
    listFolderWorkspaceFiles: async () => listing,
    readFolderWorkspaceFile: async (rootPath, filePath) => {
      reads.push(filePath)
      return { rootPath, filePath, kind: 'code', lineCount: 1, content: filePath }
    }
  }
  const { state, props } = view.mount(component, {
    tab: { id: 'code', kind: 'folder' }, rootPath: '/repo', rootName: 'repo', activeFilePath: 'a.ts', trackChatContext: false
  })
  await state.handleTabActivated()
  state.handleTabDeactivated()
  props.activeFilePath = 'b.ts'
  await flush()
  assert.deepEqual(reads, ['a.ts'])
  await state.handleTabActivated()
  assert.equal(state.selectedFile.filePath, 'b.ts')
  const deferred = Promise.withResolvers()
  view.window.electronAPI.listFolderWorkspaceFiles = () => deferred.promise
  const refresh = state.refreshWorkspace()
  props.activeFilePath = null
  await flush()
  deferred.resolve(listing)
  await refresh
  assert.deepEqual(reads, ['a.ts', 'b.ts'])
  assert.equal(state.selectedFile, null)
  assert.equal(state.selectedPath, null)
})

test('folder writes preserve unrelated selections and stale tree refreshes cannot reopen a previous file', async t => {
  const view = rendererFixture(t)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue', import.meta.url))
  const entries = ['a.ts', 'b.ts'].map(path => ({ type: 'file', name: path, path, kind: 'code' }))
  const listing = { entries, rootPath: '/repo', rootName: 'repo' }
  const reads = []
  let changed
  let listings = 0
  view.window.electronAPI = {
    onFolderWorkspaceChanged (listener) { changed = listener },
    async listFolderWorkspaceFiles () { listings++; return listing },
    async readFolderWorkspaceFile (root, path) {
      reads.push(path)
      return { rootPath: root, filePath: path, kind: 'code', lineCount: 3, content: 'one\ntwo\nthree' }
    }
  }
  const { state } = view.mount(component, { tab: { id: 'code', kind: 'folder' }, rootPath: '/repo', activeFilePath: 'a.ts', trackChatContext: false })
  await state.handleTabActivated()
  state.selectCodeLine(2)
  changed({ action: 'updated', rootPath: '/repo', filePath: 'b.ts' })
  changed({ action: 'created', rootPath: '/repo', filePath: 'c.ts' })
  await state.refreshChangedWorkspace()
  assert.equal(listings, 2)
  assert.deepEqual(reads, ['a.ts'])
  assert.equal(state.buildCodeSelectionTag(), '[[code:a.ts#L2]]')
  changed({ action: 'updated', rootPath: '/repo', filePath: 'a.ts' })
  await state.refreshChangedWorkspace()
  assert.equal(listings, 2)
  assert.deepEqual(reads, ['a.ts', 'a.ts'])
  assert.equal(state.buildCodeSelectionTag(), '[[code:a.ts#L2]]')
  const deferred = Promise.withResolvers()
  view.window.electronAPI.listFolderWorkspaceFiles = () => deferred.promise
  const refresh = state.refreshWorkspace()
  await state.openFile(entries[1])
  deferred.resolve(listing)
  await refresh
  assert.equal(state.selectedFile.filePath, 'b.ts')
  assert.deepEqual(reads, ['a.ts', 'a.ts', 'b.ts'])
})

test('folder preview never substitutes another file for a missing, binary or unreadable path', async t => {
  const view = rendererFixture(t)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue', import.meta.url))
  const binary = { type: 'file', kind: 'binary', name: 'switchwan', path: 'SwitchWan/app/bin/switchwan.app/Contents/MacOS/switchwan' }
  const unknown = { type: 'file', kind: 'unknown', name: 'tool', path: 'tool' }
  const source = { type: 'file', kind: 'code', language: 'swift', name: 'main.swift', path: 'src/main.swift' }
  const entries = [binary, unknown, { type: 'file', kind: 'code', language: 'json', name: 'config.json', path: 'config.json' },
    { type: 'directory', path: 'src', name: 'src', children: [source] }]
  const reads = []
  const saved = []
  view.window.electronAPI = {
    listFolderWorkspaceFiles: async () => ({ rootPath: '/repo', rootName: 'repo', entries }),
    readFolderWorkspaceFile: async (rootPath, filePath) => {
      reads.push(filePath)
      if (filePath !== source.path) throw new Error("Error invoking remote method 'folderWorkspace:readFile': Error: Cannot preview binary file: " + filePath)
      return { rootPath, filePath, kind: 'code', lineCount: 1, content: 'import Foundation' }
    }
  }
  const { state } = view.mount(component, {
    rootPath: '/repo', tab: { id: 'repo', kind: 'folder' }, trackChatContext: false,
    onUpdateWorkspace: workspace => saved.push(workspace.activeFilePath)
  })
  for (const [path, expected] of [[undefined, []], [binary.path, []], ['src', []], ['missing', []], [unknown.path, [unknown.path]]]) {
    state.isTreeExpanded = false
    reads.length = 0
    await state.loadWorkspaceTree(path)
    assert.deepEqual(reads, expected)
    assert.equal(state.selectedFile, null)
    assert.equal(saved.at(-1), undefined)
    if (path === unknown.path) assert.match(state.fileError, /二进制/)
    else assert.equal(state.fileError, '')
    assert.equal(state.isTreeExpanded, true)
  }
  await state.openFile(source)
  state.toggleFileTree()
  await state.refreshWorkspace()
  assert.equal(state.isTreeExpanded, false, 'a normal refresh should respect the collapsed tree')
  reads.length = 0
  await state.openFile(binary)
  assert.deepEqual(reads, [])
  assert.match(state.fileError, /二进制/)
  assert.equal(state.isTreeExpanded, true)
  assert.equal(state.selectedPath, binary.path)
  assert.equal(saved.at(-1), undefined)
  await state.openFile(unknown)
  assert.match(state.fileError, /二进制/)
  assert.doesNotMatch(state.fileError, /folderWorkspace|Error invoking|readFile/)
  assert.equal(saved.at(-1), undefined)
  await state.openFile(source)
  assert.equal(state.fileError, '')
  assert.equal(state.selectedFile.filePath, source.path)
})

test('failed restores read only the requested path and a late failure cannot replace a manual file choice', async t => {
  const view = rendererFixture(t)
  const component = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue', import.meta.url))
  const entries = Array.from({ length: 200 }, (_, i) => ({ type: 'file', kind: 'unknown', name: String(i), path: String(i) }))
  const reads = []
  view.window.electronAPI = {
    listFolderWorkspaceFiles: async () => ({ rootPath: '/repo', rootName: 'repo', entries }),
    readFolderWorkspaceFile: async (_root, path) => {
      reads.push(path)
      throw new Error("Error invoking remote method 'folderWorkspace:readFile': ENOENT")
    }
  }
  const { state } = view.mount(component, { rootPath: '/repo', tab: { id: 'repo', kind: 'folder' }, trackChatContext: false })
  await state.loadWorkspaceTree('99')
  assert.deepEqual(reads, ['99'])
  assert.equal(state.isTreeExpanded, true)
  assert.equal(state.isLoadingFile, false)
  assert.equal(state.currentActiveFilePath, null)
  assert.ok(state.fileError)
  assert.doesNotMatch(state.fileError, /Error|ENOENT|readFile/)
  const late = Promise.withResolvers()
  view.window.electronAPI.readFolderWorkspaceFile = async (rootPath, filePath) => {
    reads.push(filePath)
    if (filePath === '99') return late.promise
    return { rootPath, filePath, kind: 'text', lineCount: 1, content: 'selected' }
  }
  const restoring = state.loadWorkspaceTree('99')
  await flush()
  await state.openFile(entries[42])
  late.reject(new Error('Cannot preview binary file: 99'))
  await restoring
  assert.deepEqual(reads, ['99', '99', '42'])
  assert.equal(state.selectedFile.filePath, '42')
  assert.equal(state.fileError, '')
})
