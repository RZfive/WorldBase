import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, ref } from 'vue'
import './register-ts-hooks.mjs'
import {
  buildConversationProjectGroups,
  resolveTimeBucket,
  useConversationProjectGroupNames,
  useConversationSidebarGrouping
} from '../src/renderer/components/chat/layout/useConversationSidebarGrouping.ts'
import { normalizeAdditionalRoots, workspaceFileLocation } from '../src/shared/workspace-folders.ts'

const NOW = new Date('2026-10-15T12:00:00')

function item (id, overrides = {}) {
  return {
    id,
    title: id,
    subtitle: '',
    searchText: '',
    icon: '',
    isStreaming: false,
    pendingAuthCount: 0,
    unreadCount: 0,
    isActive: false,
    ...overrides
  }
}

test('resolveTimeBucket splits local calendar days', () => {
  assert.equal(resolveTimeBucket('2026-10-15T09:00:00', NOW), 'today')
  assert.equal(resolveTimeBucket('2026-10-14T23:30:00', NOW), 'yesterday')
  assert.equal(resolveTimeBucket('2026-10-09T00:00:00', NOW), 'last7Days')
  assert.equal(resolveTimeBucket('2026-09-20T00:00:00', NOW), 'last30Days')
  assert.equal(resolveTimeBucket('2026-08-01T00:00:00', NOW), 'older')
  assert.equal(resolveTimeBucket('not-a-date', NOW), 'older')
})

function groupingFixture (items, projects = [], pinnedIds = []) {
  const conversationItems = ref(items)
  const searchQuery = ref('')
  const projectGroupNames = ref({})
  const labels = {
    today: '今天', yesterday: '昨天', last7Days: '近 7 天', last30Days: '近 30 天',
    older: '更早', ungrouped: '未分组', deletedProjects: '已删除项目'
  }
  const composable = useConversationSidebarGrouping({
    conversationItems: computed(() => conversationItems.value),
    searchQuery,
    normalizeSearchValue: value => value.toLowerCase().trim(),
    conversationListLoaded: ref(true),
    folderEntries: computed(() => []),
    pinnedIds: ref(pinnedIds),
    projects: ref(projects),
    projectGroupNames,
    labels
  })
  return { ...composable, conversationItems, searchQuery, projectGroupNames }
}

test('time mode buckets non-empty groups in calendar order', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { groupedEntries } = groupingFixture([
    item('a', { updatedAt: '2026-10-15T08:00:00' }),
    item('b', { updatedAt: '2026-10-14T08:00:00' }),
    item('c', { updatedAt: '2026-10-01T08:00:00' })
  ])
  const groups = groupedEntries.value.filter(entry => entry.kind === 'group')
  assert.deepEqual(groups.map(group => group.groupId), ['time:today', 'time:yesterday', 'time:last30Days'])
  // empty buckets are not rendered
  assert.ok(!groups.some(group => group.groupId === 'time:last7Days'))
})

test('time mode ranks recent activity first within each creation bucket', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const first = item('first', { createdAt: '2026-10-15T08:00:00', updatedAt: '2026-10-15T08:00:00' })
  const second = item('second', { createdAt: '2026-10-15T09:00:00', updatedAt: '2026-10-15T09:00:00' })
  const yesterday = item('yesterday', { createdAt: '2026-10-14T09:00:00', updatedAt: '2026-10-14T09:00:00' })
  const { groupedEntries, conversationItems } = groupingFixture([second, first, yesterday])
  const groups = () => groupedEntries.value.map(group => [group.groupId, group.items.map(chat => chat.id)])

  assert.deepEqual(groups(), [['time:today', ['second', 'first']], ['time:yesterday', ['yesterday']]])

  const newest = item('newest', { createdAt: '2026-10-15T10:00:00', updatedAt: '2026-10-15T10:00:00' })
  conversationItems.value = [newest, second, first, yesterday]
  assert.deepEqual(groups(), [['time:today', ['newest', 'second', 'first']], ['time:yesterday', ['yesterday']]])

  conversationItems.value = [
    { ...yesterday, updatedAt: '2026-10-15T11:30:00' },
    { ...first, updatedAt: '2026-10-15T11:00:00' },
    newest,
    second
  ]
  assert.deepEqual(groups(), [['time:today', ['first', 'newest', 'second']], ['time:yesterday', ['yesterday']]])
})

test('project mode groups by project then ungrouped then deleted', () => {
  const projects = [{ id: 'p1', name: 'the-world' }]
  const grouping = groupingFixture([
    item('assigned', { updatedAt: '2026-10-15T08:00:00', projectId: 'p1' }),
    item('free', { updatedAt: '2026-10-15T07:00:00' }),
    item('legacy', { updatedAt: '2026-10-15T06:00:00', projectId: 'gone' })
  ], projects)
  grouping.setGroupingMode('project')
  const groups = grouping.groupedEntries.value.filter(entry => entry.kind === 'group')
  assert.deepEqual(groups.map(group => group.groupId), ['proj:p1', 'ungrouped', 'deleted'])
  const deleted = groups.find(group => group.groupId === 'deleted')
  assert.deepEqual(deleted.items.map(item => item.id), ['legacy'])
})

test('new and resumed conversations rise within their own project without reordering projects', () => {
  const projects = [{ id: 'p1', name: 'First project' }, { id: 'p2', name: 'Second project' }]
  const first = item('first', { createdAt: '2026-10-15T09:00:00', updatedAt: '2026-10-15T09:00:00', projectId: 'p1' })
  const second = item('second', { createdAt: '2026-10-15T10:00:00', updatedAt: '2026-10-15T10:00:00', projectId: 'p2' })
  const grouping = groupingFixture([second, first], projects)
  grouping.setGroupingMode('project')
  const groups = () => grouping.groupedEntries.value.map(group => [group.groupId, group.items.map(chat => chat.id)])
  assert.deepEqual(groups(), [['proj:p1', ['first']], ['proj:p2', ['second']]])

  const newest = item('newest', { createdAt: '2026-10-15T11:00:00', updatedAt: '2026-10-15T11:00:00', projectId: 'p2' })
  grouping.conversationItems.value = [newest, second, first]
  assert.deepEqual(groups(), [['proj:p1', ['first']], ['proj:p2', ['newest', 'second']]])

  grouping.conversationItems.value = [{ ...second, updatedAt: '2026-10-15T11:30:00' }, newest, first]
  assert.deepEqual(groups(), [['proj:p1', ['first']], ['proj:p2', ['second', 'newest']]])
})

test('workspace activity respects pins and breaks ties by creation time then id', () => {
  const chat = (id, createdAt, updatedAt) => item(id, { workspaceRootPath: '/repo', createdAt, updatedAt })
  const early = '2026-10-14T08:00:00Z'
  const late = '2026-10-15T08:00:00Z'
  const latest = '2026-10-15T11:30:00Z'
  const rows = [
    chat('invalid', 'bad', 'bad'),
    chat('old', early, latest),
    chat('z', late, latest),
    chat('a', late, latest),
    chat('new', '2026-10-15T11:00:00Z'),
    chat('fallback', late, 'bad'),
    chat('pinned', early, early)
  ]
  const grouping = groupingFixture(rows, [], ['pinned'])
  grouping.setGroupingMode('project')
  const order = () => grouping.groupedEntries.value[0].items.map(row => row.id)
  const expected = ['pinned', 'a', 'z', 'old', 'new', 'fallback', 'invalid']
  assert.deepEqual(order(), expected)
  grouping.conversationItems.value = [...rows].reverse()
  assert.deepEqual(order(), expected)
})

function persistedGroups (t) {
  const original = globalThis.window
  const storage = new Map()
  globalThis.window = { localStorage: {
    getItem: key => storage.get(key),
    setItem: (key, value) => storage.set(key, value)
  } }
  t.after(() => { globalThis.window = original })
  const projects = ref([{ id: 'app', name: 'App' }, { id: 'unused', name: 'Unused' }])
  const labels = { ungrouped: 'Ungrouped', deletedProjects: 'Removed' }
  function load () {
    const catalog = useConversationProjectGroupNames(projects)
    const groups = items => buildConversationProjectGroups(items, projects.value, labels, catalog.projectGroupNames.value)
    return { ...catalog, groups, projects }
  }
  return load
}

test('the last chat can be deleted without deleting the workspace, even across restarts', t => {
  const load = persistedGroups(t)
  const catalog = load()
  const chat = item('a', { workspaceRootPath: '/dev/web', workspaceRootName: 'Website' })
  catalog.rememberProjectGroups([item('b', { projectId: 'app' }), chat])
  catalog.rememberProjectGroups([])
  const restarted = load()
  assert.deepEqual(restarted.groups([]).map(group => [group.groupId, group.label, group.items]), [
    ['proj:app', 'App', []], ['ws:/dev/web', 'Website', []]
  ])
  restarted.setProjectGroupName('ws:/dev/web', 'Website & API')
  assert.equal(load().groups([chat]).find(group => group.groupId === 'ws:/dev/web').label, 'Website & API')
  restarted.setProjectGroupName('ws:/dev/web', null)
  restarted.setProjectGroupName('proj:app', null)
  const removed = load()
  removed.rememberProjectGroups([chat])
  assert.deepEqual(removed.groups([]), [])
  assert.deepEqual(removed.groups([chat]).map(group => [group.groupId, group.items]), [['ungrouped', [chat]]])
})

test('a discovered workspace keeps its position when projects are registered and the sidebar reloads', t => {
  const load = persistedGroups(t)
  const catalog = load()
  const workspace = item('workspace', { createdAt: '2026-10-15T08:00:00', updatedAt: '2026-10-15T08:00:00', workspaceRootPath: '/dev/web' })
  const project = item('project', { createdAt: '2026-10-15T09:00:00', updatedAt: '2026-10-15T09:00:00', projectId: 'app' })
  catalog.projects.value = []
  catalog.rememberProjectGroups([workspace])
  const oldGroup = 'ws:/dev/web'
  assert.deepEqual(catalog.groups([workspace]).map(group => group.groupId), [oldGroup])

  catalog.projects.value = [{ id: 'app', name: 'App', rootPath: '/dev/app' }]
  const expected = [oldGroup, 'proj:app']
  assert.deepEqual(catalog.groups([workspace]).map(group => group.groupId), expected)
  catalog.rememberProjectGroups([project, workspace])
  assert.deepEqual(catalog.groups([project, workspace]).map(group => group.groupId), expected)
  assert.deepEqual(load().groups([workspace, project]).map(group => group.groupId), expected)

  catalog.projects.value = [...catalog.projects.value, { id: 'web', name: 'Website', rootPath: '/dev/web' }]
  assert.deepEqual(load().groups([project, workspace]).map(group => group.groupId), ['proj:web', 'proj:app'])
})

test('forks and follow-ups keep the first workspace id, label, position and collapse state across path aliases', t => {
  const load = persistedGroups(t)
  const catalog = load()
  const root = 'C:\\Dev\\Client'
  const original = item('original', { workspaceRootPath: root, workspaceRootName: 'Client' })
  const fork = item('fork', { workspaceRootPath: 'c:/dev/client/', workspaceRootName: 'Other name' })
  catalog.rememberProjectGroups([original, item('other', { projectId: 'app' }), fork])
  catalog.setProjectGroupName(`ws:${root}`, 'Custom label')
  catalog.setWorkspaceFolders(fork.workspaceRootPath, ['D:\\Shared'])
  const restored = load()
  const followup = { ...original, workspaceRootPath: 'C:/DEV/CLIENT' }
  restored.rememberProjectGroups([fork, followup])
  assert.deepEqual(Object.keys(restored.projectGroupNames.value), [`ws:${root}`, 'proj:app'])
  assert.equal(restored.groupForPath(fork.workspaceRootPath), `ws:${root}`)
  assert.deepEqual(restored.workspaceFolders.value[`ws:${root}`], ['D:\\Shared'])
  const grouping = groupingFixture([fork, followup], restored.projects.value)
  grouping.projectGroupNames.value = restored.projectGroupNames.value
  grouping.setGroupingMode('project')
  grouping.toggleGroupCollapsed(`ws:${root}`)
  const [workspace, app] = grouping.groupedEntries.value
  assert.equal(app.groupId, 'proj:app')
  assert.equal(workspace.workspaceRoot, root)
  assert.equal(workspace.label, 'Custom label')
  assert.equal(workspace.collapsed, true)
  assert.deepEqual(workspace.items.map(row => row.id), ['fork', 'original'])

  restored.projects.value = [{ id: 'client', name: 'Client', rootPath: 'c:/dev/client' }, ...restored.projects.value]
  assert.deepEqual(restored.groups([fork, original]).map(group => group.groupId), ['proj:client', 'proj:app'])
})

test('old duplicate workspace entries collapse without reviving a removed group or merging distinct POSIX roots', t => {
  const load = persistedGroups(t)
  window.localStorage.setItem('conversation-sidebar-project-groups', JSON.stringify({
    'ws:/dev/web': 'Web', 'ws:/dev/web/': 'Duplicate', 'ws:/dev/removed/': null, 'ws:/dev/removed': 'Duplicate'
  }))
  const rows = [
    item('old', { workspaceRootPath: '/dev/web' }), item('fork', { workspaceRootPath: '/dev/web/' }),
    item('case', { workspaceRootPath: '/dev/Web' }), item('nested', { workspaceRootPath: '/dev/web/src' }),
    item('removed', { workspaceRootPath: '/dev/removed' })
  ]
  const catalog = load()
  catalog.rememberProjectGroups(rows)
  assert.deepEqual(load().groups(rows).map(group => [group.groupId, group.label, group.items.map(row => row.id)]), [
    ['ws:/dev/web', 'Web', ['fork', 'old']], ['ws:/dev/Web', 'Web', ['case']],
    ['ws:/dev/web/src', 'src', ['nested']], ['ungrouped', 'Ungrouped', ['removed']]
  ])
  catalog.setProjectGroupName('ws:/dev/web/', null)
  assert.deepEqual(load().groups(rows.slice(0, 2)).find(group => group.groupId === 'ungrouped').items.map(row => row.id), ['fork', 'old'])
  catalog.restoreProjectGroup('ws:/dev/web/')
  assert.equal(load().groups(rows.slice(0, 2))[0].groupId, 'ws:/dev/web')
})

test('workspace folders are shared by primary root and survive registration without duplicating groups', t => {
  const load = persistedGroups(t)
  const catalog = load()
  catalog.rememberProjectGroups([item('old', { workspaceRootPath: '/web' })])
  catalog.setWorkspaceFolders('/web', ['/web/', '/api', '/app', '/api/', 'relative', '', null])
  const restored = load()
  assert.deepEqual(restored.workspaceFolders.value['ws:/web'], ['/api', '/app'])
  assert.deepEqual(restored.additionalRootsFor('/api'), [])
  restored.projects.value = [{ id: 'custom', name: 'Client', rootPath: '/web' }]
  assert.deepEqual(restored.groups([]).map(group => group.groupId), ['proj:custom'])
  assert.deepEqual(restored.workspaceFolders.value['proj:custom'], ['/api', '/app'])
  restored.setWorkspaceFolders('/web', ['/app'])
  assert.deepEqual(load().additionalRootsFor('/web'), ['/app'])
  restored.setProjectGroupName('proj:custom', null)
  const removed = load()
  assert.deepEqual(removed.additionalRootsFor('/web'), [])
  assert.deepEqual(removed.groups([]), [])
})

test('file links resolve inside the selected folder, with boundary checks and Windows path handling', () => {
  assert.deepEqual(normalizeAdditionalRoots('C:\\Client', ['c:/client/', 'D:\\Api', 'D:/api/', 'x']), ['D:\\Api'])
  assert.deepEqual(workspaceFileLocation('C:\\Client', ['D:\\Api'], 'D:/api/src/File.ts'), {
    rootPath: 'D:\\Api', filePath: 'src/File.ts'
  })
  assert.deepEqual(workspaceFileLocation('/work', ['/work/api'], '/work/api/src/index.ts'), {
    rootPath: '/work/api', filePath: 'src/index.ts'
  })
  assert.equal(workspaceFileLocation('/web', ['/api'], '/api-backup/test.ts'), undefined)
  assert.equal(workspaceFileLocation('/web', ['/api'], '/api/../secret.ts'), undefined)
})

test('search shows most recently updated matches first even if activity arrives out of order', () => {
  const { groupedEntries, searchQuery } = groupingFixture([
    item('alpha-today', { createdAt: '2026-10-15T08:00:00', updatedAt: '2026-10-15T09:00:00' }),
    item('beta-today', { createdAt: '2026-10-15T07:00:00', updatedAt: '2026-10-15T10:00:00' }),
    item('gamma-old', { updatedAt: '2026-08-01T07:00:00' })
  ])
  searchQuery.value = 'today'
  const entries = groupedEntries.value
  assert.ok(entries.every(entry => entry.kind === 'conversation'))
  assert.deepEqual(entries.map(entry => entry.item.id), ['beta-today', 'alpha-today'])
})

test('workspace code directories group like projects for unowned conversations', () => {
  const projects = [{ id: 'p1', name: 'the-world' }]
  const grouping = groupingFixture([
    item('owned', { updatedAt: '2026-10-15T08:00:00', projectId: 'p1' }),
    item('ext1', { updatedAt: '2026-10-15T07:00:00', workspaceRootPath: '/Users/dev/app-a', workspaceRootName: 'app-a' }),
    item('ext2', { updatedAt: '2026-10-15T06:00:00', workspaceRootPath: '/Users/dev/app-a', workspaceRootName: 'app-a' }),
    item('ext-other', { updatedAt: '2026-10-15T05:00:00', workspaceRootPath: '/Users/dev/app-b' }),
    item('loose', { updatedAt: '2026-10-15T04:00:00' })
  ], projects)
  grouping.setGroupingMode('project')
  const groups = grouping.groupedEntries.value.filter(entry => entry.kind === 'group')
  assert.deepEqual(groups.map(group => [group.groupId, group.groupKind]), [
    ['proj:p1', 'project'],
    ['ws:/Users/dev/app-a', 'workspace'],
    ['ws:/Users/dev/app-b', 'workspace'],
    ['ungrouped', 'ungrouped']
  ])
  const wsA = groups.find(group => group.groupId === 'ws:/Users/dev/app-a')
  assert.equal(wsA.label, 'app-a')
  assert.deepEqual(wsA.items.map(item => item.id), ['ext1', 'ext2'])
  const wsB = groups.find(group => group.groupId === 'ws:/Users/dev/app-b')
  assert.equal(wsB.label, 'app-b')
})

test('pinned conversations join their project group instead of floating to the top', () => {
  const projects = [{ id: 'p1', name: 'the-world' }]
  const grouping = groupingFixture([
    item('pinned-free', { updatedAt: '2026-10-15T10:00:00' }),
    item('plain', { updatedAt: '2026-10-15T09:00:00' }),
    item('pinned-owned', { updatedAt: '2026-10-15T08:00:00', projectId: 'p1' }),
    item('owned', { updatedAt: '2026-10-15T07:00:00', projectId: 'p1' })
  ], projects, ['pinned-free', 'pinned-owned'])
  grouping.setGroupingMode('project')
  // No global pinned section in project mode — every entry is a group.
  assert.ok(grouping.groupedEntries.value.every(entry => entry.kind === 'group'))
  const ungrouped = grouping.groupedEntries.value.find(entry => entry.groupId === 'ungrouped')
  assert.equal(ungrouped.items[0].id, 'pinned-free')
  assert.equal(ungrouped.items[0].isPinned, true)
  const proj = grouping.groupedEntries.value.find(entry => entry.groupId === 'proj:p1')
  assert.deepEqual(proj.items.map(item => item.id), ['pinned-owned', 'owned'])
  assert.equal(proj.items[0].isPinned, true)
  assert.equal(proj.items[1].isPinned, undefined)
})

test('registered folder projects capture conversations by workspace root path', () => {
  const projects = [
    { id: 'cproj_x', name: '营销资料库', rootPath: '/Users/dev/docs' },
    { id: 'cproj_empty', name: '空工作区', rootPath: '/Users/dev/empty' }
  ]
  const grouping = groupingFixture([
    item('assigned', { updatedAt: '2026-10-15T08:00:00', projectId: 'cproj_x' }),
    item('attached', { updatedAt: '2026-10-15T07:00:00', workspaceRootPath: '/Users/dev/docs', workspaceRootName: 'docs' }),
    item('other-root', { updatedAt: '2026-10-15T06:00:00', workspaceRootPath: '/Users/dev/elsewhere' })
  ], projects)
  grouping.setGroupingMode('project')
  const groups = grouping.groupedEntries.value.filter(entry => entry.kind === 'group')
  assert.deepEqual(groups.map(group => group.groupId), ['proj:cproj_x', 'proj:cproj_empty', 'ws:/Users/dev/elsewhere'])
  const proj = groups.find(group => group.groupId === 'proj:cproj_x')
  assert.deepEqual(proj.items.map(item => item.id), ['assigned', 'attached'])
  assert.deepEqual(groups.find(group => group.groupId === 'proj:cproj_empty').items, [])
})

test('project group name changes update labels without changing group identity or membership', () => {
  const projects = [
    { id: 'managed', name: 'Managed project' },
    { id: 'cproj_folder', name: 'Registered folder', rootPath: '/dev/folder' }
  ]
  const grouping = groupingFixture([
    item('managed-chat', { projectId: 'managed' }),
    item('registered-chat', { workspaceRootPath: '/dev/folder' }),
    item('workspace-chat', { workspaceRootPath: '/dev/workspace', workspaceRootName: 'Workspace' })
  ], projects)
  grouping.setGroupingMode('project')
  grouping.toggleGroupCollapsed('proj:cproj_folder')
  grouping.projectGroupNames.value = {
    'proj:managed': 'Managed alias',
    'proj:cproj_folder': 'Folder alias',
    'ws:/dev/workspace': 'Workspace alias'
  }

  assert.deepEqual(grouping.groupedEntries.value.map(group => [group.groupId, group.label, group.items.map(item => item.id)]), [
    ['proj:managed', 'Managed alias', ['managed-chat']],
    ['proj:cproj_folder', 'Folder alias', ['registered-chat']],
    ['ws:/dev/workspace', 'Workspace alias', ['workspace-chat']]
  ])
  assert.equal(grouping.groupedEntries.value.find(group => group.groupId === 'proj:cproj_folder').collapsed, true)
})

test('removing project groups keeps their conversations in Ungrouped without recreating folder groups', () => {
  const projects = [
    { id: 'managed', name: 'Managed project' },
    { id: 'cproj_folder', name: 'Registered folder', rootPath: '/dev/folder' },
    { id: 'cproj_empty', name: 'Empty folder', rootPath: '/dev/empty' }
  ]
  const grouping = groupingFixture([
    item('managed-chat', { projectId: 'managed' }),
    item('registered-chat', { projectId: 'cproj_folder', workspaceRootPath: '/dev/folder' }),
    item('attached-chat', { workspaceRootPath: '/dev/folder' }),
    item('workspace-chat', { workspaceRootPath: '/dev/workspace' }),
    item('other-chat', { workspaceRootPath: '/dev/other' }),
    item('deleted-chat', { projectId: 'missing' })
  ], projects)
  grouping.setGroupingMode('project')
  grouping.projectGroupNames.value = {
    'proj:managed': null,
    'proj:cproj_folder': null,
    'proj:cproj_empty': null,
    'ws:/dev/workspace': null
  }

  const groups = grouping.groupedEntries.value
  assert.deepEqual(groups.map(group => group.groupId), ['ws:/dev/other', 'ungrouped', 'deleted'])
  const ungrouped = groups.find(group => group.groupId === 'ungrouped').items
  assert.deepEqual(ungrouped.map(item => item.id).sort(), ['attached-chat', 'managed-chat', 'registered-chat', 'workspace-chat'])
  assert.equal(ungrouped.find(item => item.id === 'registered-chat').projectId, 'cproj_folder')
  assert.equal(ungrouped.find(item => item.id === 'workspace-chat').workspaceRootPath, '/dev/workspace')

  grouping.projectGroupNames.value = {}
  assert.ok(grouping.groupedEntries.value.some(group => group.groupId === 'proj:cproj_folder'))
  assert.ok(grouping.groupedEntries.value.some(group => group.groupId === 'ws:/dev/workspace'))
})

test('mode persists and folder mode passes entries through', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const folderEntry = { kind: 'folder', folder: { id: 'f1', name: 'F', conversationIds: ['a'], collapsed: false }, isPinned: false, items: [], visibleItems: [], previewItems: [] }
  const searchQuery = ref('')
  const composable = useConversationSidebarGrouping({
    conversationItems: computed(() => [item('a', { updatedAt: '2026-10-15T08:00:00' })]),
    searchQuery,
    normalizeSearchValue: value => value.toLowerCase().trim(),
    conversationListLoaded: ref(true),
    folderEntries: computed(() => [folderEntry]),
    pinnedIds: ref([]),
    projects: ref([]),
    labels: { today: '今天', yesterday: '昨天', last7Days: '近 7 天', last30Days: '近 30 天', older: '更早', ungrouped: '未分组', deletedProjects: '已删除项目' }
  })
  composable.setGroupingMode('folders')
  assert.deepEqual(composable.groupedEntries.value, [folderEntry])
  composable.toggleGroupCollapsed('time:today')
  composable.setGroupingMode('time')
  assert.equal(composable.groupedEntries.value.find(entry => entry.kind === 'group')?.collapsed, true)
  composable.toggleGroupCollapsed('time:today')
  assert.equal(composable.groupedEntries.value.find(entry => entry.kind === 'group')?.collapsed, false)
})
