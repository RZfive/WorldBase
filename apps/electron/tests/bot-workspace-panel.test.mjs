import assert from 'node:assert/strict'
import test from 'node:test'
import { h, inject, nextTick } from 'vue'
import { botRunReferences, matchBotOutput, openBotOutputKey } from '../src/renderer/components/chat/panel/bot-workspace.ts'
import { openWorkspaceFileKey } from '../src/renderer/components/workspace/workspace-file.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const [Panel, Workspace, Projects, Preview, Outputs] = await Promise.all([
  'LongTermGoalPanel', 'BotWorkspace', 'BotProjects', 'BotFilePreview', 'BotOutputFiles'
].map(name => loadSetupComponent(new URL('../src/renderer/components/chat/layout/' + name + '.vue', import.meta.url))))

const goal = { id: 'weekly', title: '周报', status: 'active', openInterventions: [] }
const root = '/bots/weekly'
const output = { path: 'out/报告.md', size: 36, mtimeMs: 123, snapshotPath: '/copies/first/out/报告.md' }
const run = { id: 'first', goalId: goal.id, startedAt: '2026-01-01', status: 'completed', outputFiles: [output] }
const turn = {
  id: 'second', goalId: goal.id, role: 'assistant', createdAt: '2026-01-02', content: '已保存',
  outputFiles: [{ ...output, snapshotPath: '/copies/second/out/报告.md' }]
}

test('outputs match exact paths before unique aliases, without guessing between duplicate basenames or absolute roots', () => {
  const other = { ...output, path: 'nested/报告.md' }
  assert.equal(matchBotOutput([output], '报告.md', root), output)
  assert.equal(matchBotOutput([output, other], '报告.md', root), undefined)
  assert.equal(matchBotOutput([output, other], './nested/报告.md', root), other)
  assert.equal(matchBotOutput([output, other], root + '/out/报告.md', root), output)
  assert.equal(matchBotOutput([output, other], 'sandbox:/mnt/data/out/报告.md', root), output)
  assert.equal(matchBotOutput([output, other], '/mnt/data/nested/报告.md', root), other)
  assert.equal(matchBotOutput([output, other], 'sandbox:/mnt/data/报告.md', root), undefined)
  assert.equal(matchBotOutput([output], '/bots/sibling/out/报告.md', root), undefined)
  assert.equal(matchBotOutput([output], 'C:\\Bots\\Weekly\\OUT\\报告.md', 'c:/bots/weekly'), output)
  assert.equal(matchBotOutput([output], '/bots/weekly/OUT/报告.md', root), undefined)
  const duplicate = { ...output, path: 'a/out/报告.md' }
  assert.equal(matchBotOutput([duplicate, output], 'out/报告.md', root), output)
  assert.equal(matchBotOutput([duplicate, { ...output, path: 'b/out/报告.md' }], 'out/报告.md', root), undefined)
})

test('outputs show only the shortest distinguishing suffix and keep paths and snapshots when filtered', t => {
  const paths = [
    '/Users/me/Application Support/projects/app/lib/data.js',
    'reports/今年/out/报告.md', 'reports/去年/out/报告.md', 'C:\\Projects\\归档\\报告.md',
    'today.csv', 'history/today.csv'
  ]
  const outputFiles = paths.map(path => ({ ...output, path }))
  const { state, props } = rendererFixture(t).mount(Outputs, { source: { outputFiles }, limit: 2 })
  assert.deepEqual(state.visible.map(row => row.label), ['data.js', '今年/out/报告.md'])
  state.expanded = true
  assert.deepEqual(state.visible.map(row => row.label), [
    'data.js', '今年/out/报告.md', '去年/out/报告.md', '归档/报告.md', 'today.csv', 'history/today.csv'
  ])
  props.query = ' REPORTS/去年 '
  assert.deepEqual(state.visible, [{ path: paths[2], label: '去年/out/报告.md', file: outputFiles[2] }])
})

test('older reports deduplicate local references and ignore scheduler metadata and non-file progress', t => {
  const old = {
    id: 'old', startedAt: '2025-01-01',
    resultText: '[本周](out/报告.md) [来源](https://example.com/in.pdf)\n<!-- LONG_TERM_GOAL_RUN_METADATA {"path":"hidden.pdf"} -->',
    progressSummary: '请看 `./out/报告.md`。',
    evidence: ['数据：out/raw.csv', 'out/报告.md'],
    progress: [{ kind: 'file', detail: 'result.zip' }, { kind: 'thinking', detail: 'ignore.txt' }]
  }
  assert.deepEqual(botRunReferences(old), ['out/报告.md', 'out/raw.csv', 'result.zip'])
  assert.deepEqual(botRunReferences({ ...old, outputFiles: [output] }), [])
  const { state, props } = rendererFixture(t).mount(Outputs, { source: old, run: old, limit: 1 })
  assert.deepEqual(state.visible.map(row => row.path), ['out/报告.md'])
  assert.equal(state.visible[0].label, '报告.md')
  state.expanded = true
  assert.equal(state.visible.length, 3)
  props.source = run
  assert.equal(state.rows[0].file.path, output.path)
  assert.equal(state.rows.length, 1)
})

// Bind a child through Vue's normal injection chain to check the same handlers
// used by reports, completed chat messages and the per-run file list.
function mountPanel (fixture, snapshot = {}, bot = goal) {
  let host, openOutput
  const probe = {
    setup () {
      host = inject(openWorkspaceFileKey)
      openOutput = inject(openBotOutputKey)
      return () => null
    }
  }
  const panel = fixture.mount({ ...Panel, render: () => h(probe) }, {
    goal: bot, snapshot, saveSettings: async () => {}
  })
  return { ...panel, host, openOutput }
}

test('report, message and context-menu links open their own version when a later run overwrites the same file', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  const actions = []
  const live = { filePath: root + '/' + output.path, kind: 'file', size: output.size, mtimeMs: 999 }
  fixture.window.electronAPI = {
    getBotWorkspaceRoot: async () => root,
    resolveLocalFile: async req => {
      calls.push(req)
      return req.path.startsWith('/copies/') ? { filePath: req.path, kind: 'file' } : live
    },
    localFileMenu: async file => { actions.push(['menu', file.filePath]); return 'reveal' },
    localFileAction: async (path, action) => { actions.push([action, path]) }
  }
  const { state, host, openOutput } = mountPanel(fixture, { runs: [run], conversations: [turn] },
    { ...goal, extraWorkspaceFolders: [{ path: '/other', mode: 'read' }] })
  state.openRun(run.id)
  await host.follow('报告.md')
  assert.equal(state.preview.version, 'snapshot')
  assert.equal(state.preview.file.filePath, output.snapshotPath)
  assert.equal(state.preview.currentPath, live.filePath)
  assert.deepEqual(calls.map(req => [req.path, req.exact]), [[output.path, true], [output.snapshotPath, true]])
  assert.deepEqual(calls[0].additionalRoots, [])
  await host.follow('报告.md', { messageId: turn.id })
  assert.equal(state.preview.file.filePath, turn.outputFiles[0].snapshotPath)
  await openOutput(output.path, run.outputFiles, true)
  assert.deepEqual(actions, [['menu', output.snapshotPath], ['reveal', output.snapshotPath]])
  await host.follow('报告.md', { relativeTo: '/other/index.md' })
  assert.equal(calls.at(-1).relativeTo, '/other/index.md')
  assert.deepEqual(calls.at(-1).additionalRoots, ['/other'])
  assert.ok(!calls.at(-1).exact)
  await host.follow('out/报告.md', { exact: true, messageId: 'unrelated' })
  assert.equal(calls.at(-1).exact, true)
  assert.deepEqual(calls.at(-1).additionalRoots, [])
  live.mtimeMs = output.mtimeMs
  await openOutput(output.path, run.outputFiles)
  assert.equal(state.preview.file.filePath, live.filePath)
  assert.equal(state.preview.version, undefined)
})

test('deleted or inaccessible originals use their own copy, and expired history flags the changed live file', async t => {
  const fixture = rendererFixture(t)
  let result = { kind: 'missing', filePath: root + '/' + output.path }
  let copy = { kind: 'file', filePath: output.snapshotPath }
  fixture.window.electronAPI = {
    getBotWorkspaceRoot: async () => root,
    resolveLocalFile: async ({ path }) => {
      if (path === output.snapshotPath) return copy
      if (result instanceof Error) throw result
      return result
    }
  }
  const { state, openOutput } = mountPanel(fixture)
  await openOutput(output.path, [output])
  assert.equal(state.preview.file.filePath, output.snapshotPath)
  result = new Error('EACCES permission denied')
  await openOutput(output.path, [output])
  assert.equal(state.preview.version, 'snapshot')
  copy = { ...copy, kind: 'missing' }
  await openOutput(output.path, [output])
  assert.ok(state.preview.error)
  result = { kind: 'file', filePath: root + '/' + output.path, size: 90, mtimeMs: output.mtimeMs }
  await openOutput(output.path, [output])
  assert.equal(state.preview.version, 'expired')
  await openOutput(output.path, [{ ...output, snapshotPath: undefined }])
  assert.equal(state.preview.version, 'changed')
})

test('Bot workspace and details are mutually exclusive, and switching Bots discards in-flight previews and projects', async t => {
  const fixture = rendererFixture(t)
  const directory = Promise.withResolvers()
  const read = Promise.withResolvers()
  fixture.window.electronAPI = {
    getBotWorkspaceRoot: async () => root,
    getProjectWorkspaceRoot: async id => id === 'stale' ? directory.promise : { rootPath: '/projects/' + id },
    resolveLocalFile: async () => read.promise
  }
  const { state, props, openOutput } = mountPanel(fixture, {}, { ...goal, targetProjectIds: ['stale'] })
  state.toggleDetails()
  assert.equal(state.detailsVisible, true)
  state.toggleWorkspace()
  assert.equal(state.workspaceOpen, true)
  assert.equal(state.detailsVisible, false)
  state.toggleDetails()
  assert.equal(state.workspaceOpen, false)
  state.toggleWorkspace()
  const pending = openOutput(output.path, [output])
  await flush()
  assert.equal(state.preview.path, output.path)
  state.closeDrawer()
  assert.equal(state.workspaceOpen, true)
  props.goal = { ...goal, id: 'new', targetProjectIds: ['fresh', 'fresh'] }
  await nextTick()
  read.resolve({ kind: 'file', filePath: '/old/报告.md' })
  directory.resolve({ rootPath: '/projects/stale' })
  await pending
  await flush()
  assert.equal(state.workspaceOpen, false)
  assert.equal(state.preview, undefined)
  assert.deepEqual(state.projects.map(project => project.rootPath), ['/projects/fresh'])
})

test('the workspace tree expands independently of search, and outputs search includes chat turns and older runs', async t => {
  const fixture = rendererFixture(t)
  const file = { type: 'file', path: output.path, name: '报告.md' }
  const folder = { type: 'directory', path: 'out', name: 'out', children: [file] }
  const opened = []
  let refreshes = 0
  fixture.window.electronAPI = {
    getBotWorkspaceInfo: async id => {
      refreshes++
      return { goalId: id, rootPath: root, entries: [folder, { type: 'file', path: 'other.csv', name: 'other.csv' }] }
    }
  }
  const old = { id: 'old', startedAt: '2025-01-01', resultText: '旧版 old.pdf' }
  const { state, props } = fixture.mount(Workspace, {
    goal, projects: [], runs: [run, old], turns: [turn, { ...turn, id: 'user', role: 'user' }]
  }, [app => app.provide(openWorkspaceFileKey, { follow: (path, options) => opened.push([path, options]) })])
  await flush()
  const rows = () => state.rows.map(({ entry, depth }) => [entry.path, depth])
  assert.deepEqual(rows(), [['out', 0], ['other.csv', 0]])
  state.activate(folder)
  assert.deepEqual(rows(), [['out', 0], ['out/报告.md', 1], ['other.csv', 0]])
  state.activate(folder)
  state.query = ' OUT/报告.MD '
  assert.deepEqual(rows(), [['out/报告.md', 1]])
  await state.activate(state.rows[0].entry)
  assert.deepEqual(opened, [['out/报告.md', { exact: true }]])
  const ids = () => state.matchingGroups.map(group => group.source.id)
  assert.deepEqual(ids(), ['second', 'first'])
  state.query = 'old.pdf'
  assert.deepEqual(ids(), ['old'])
  state.query = ''
  assert.deepEqual(rows(), [['out', 0], ['other.csv', 0]])
  assert.deepEqual(ids(), ['second', 'first', 'old'])
  props.runs = [{ ...run, finishedAt: '2026-01-03' }, old]
  await flush()
  assert.equal(refreshes, 2)
  props.turns = [{ ...turn, id: 'next' }]
  await flush()
  assert.equal(refreshes, 3)
})

test('a switched workspace ignores late responses and permits retry after a failed listing', async t => {
  const fixture = rendererFixture(t)
  const initial = Promise.withResolvers()
  fixture.window.electronAPI = {
    getBotWorkspaceInfo: async id => {
      if (id === goal.id) return initial.promise
      throw new Error('inaccessible')
    }
  }
  const { state, props } = fixture.mount(Workspace, { goal, projects: [], runs: [], turns: [] })
  state.query = 'old'
  state.activate({ type: 'directory', path: 'out' })
  props.goal = { ...goal, id: 'fresh' }
  await flush()
  assert.ok(state.error)
  assert.equal(state.query, '')
  assert.equal(state.expanded.size, 0)
  fixture.window.electronAPI.getBotWorkspaceInfo = async id => ({ goalId: id, rootPath: '/fresh', entries: [] })
  await state.refresh()
  initial.resolve({ goalId: goal.id, rootPath: root, entries: [] })
  await flush()
  assert.equal(state.info.rootPath, '/fresh')
  assert.equal(state.error, '')
  assert.equal(state.loading, false)
})

test('linked apps use their own icons and names, keep file roots and ignore unavailable or unsafe destinations', async t => {
  const fixture = rendererFixture(t)
  const apps = {
    local: { name: '报告', icon: 'svg:database', type: 'fullstack' },
    web: { name: '网站', icon: 'https://example.org/icon.png', kind: 'web', url: 'https://example.org/weekly' },
    unsafe: { kind: 'web', url: 'javascript:alert(1)' }
  }
  fixture.window.electronAPI = {
    getProjectWorkspaceRoot: async id => id === 'local' ? { rootName: '旧名称', rootPath: '/projects/周 报' } : null,
    getProject: async id => {
      if (!apps[id]) throw new Error('missing')
      return apps[id]
    }
  }
  const { state } = mountPanel(fixture, {}, {
    ...goal, targetProjectIds: ['local', 'web', 'unsafe', 'missing']
  })
  await flush()
  const [local, web, unsafe, missing] = state.projects
  assert.equal(local.rootPath, '/projects/周 报')
  assert.equal(local.name, apps.local.name)
  assert.equal(local.icon, apps.local.icon)
  assert.equal(local.type, 'fullstack')
  assert.equal(web.type, 'web')
  assert.equal(web.icon, apps.web.icon)
  assert.equal(web.url, apps.web.url)
  assert.equal(unsafe.url, undefined)
  assert.equal(missing.rootPath, undefined)
  assert.equal(missing.name, '')
})

test('app shortcuts start stopped apps once, open web pages and allow retry after failure', async t => {
  const fixture = rendererFixture(t)
  const local = { id: 'app', name: '报告', rootPath: '/projects/周 报' }
  const web = { id: 'web', name: '网站', url: 'https://example.org/weekly' }
  const missing = { id: 'missing', name: '' }
  const actions = []
  let status = 'stopped'
  fixture.window.electronAPI = {
    getProjectStatus: async () => ({ status }),
    startProject: async id => { actions.push(['start', id]); status = 'running' },
    openProjectWindow: async id => { actions.push(['open', id]); return { success: true } }
  }
  const { state } = fixture.mount(Projects, { projects: [local, web, missing], onOpenLink: url => actions.push(['web', url]) })
  assert.ok(state.label(local).includes(local.name) && !state.label(local).includes(local.rootPath))
  assert.ok(state.label(web).includes(web.name) && !state.label(web).includes(web.url))
  await Promise.all([state.launch(local), state.launch(local)])
  await state.launch(local)
  await state.launch(web)
  await state.launch(missing)
  assert.deepEqual(actions, [
    ['start', local.id], ['open', local.id], ['open', local.id], ['web', web.url]
  ])
  fixture.window.electronAPI.openProjectWindow = async () => ({ success: false })
  await state.launch(local)
  assert.equal(state.error, local.id)
  assert.equal(state.busy, '')
  fixture.window.electronAPI.openProjectWindow = async () => ({ success: true })
  await state.launch(local)
  assert.equal(state.error, '')
})

test('a late text preview never replaces the newly selected document, and reveal uses the displayed version', async t => {
  const fixture = rendererFixture(t)
  const read = Promise.withResolvers()
  const actions = []
  fixture.window.electronAPI = {
    readFolderWorkspaceFile: async (...args) => { actions.push(args); return read.promise },
    importDocument: async path => ({ artifact: { id: path, render: { status: 'ready' } } }),
    localFileAction: async (...args) => actions.push(args)
  }
  const { state, props } = fixture.mount(Preview, {
    preview: { path: output.path, file: { filePath: output.snapshotPath, kind: 'file' }, version: 'snapshot' }
  })
  assert.equal(state.loading, true)
  assert.deepEqual(actions, [['/copies/first/out/', '报告.md']])
  props.preview = { path: 'next.pdf', file: { filePath: '/copies/new/next.pdf', kind: 'file' } }
  await flush()
  read.resolve({ kind: 'markdown', content: 'stale content' })
  await flush()
  assert.equal(state.name, 'next.pdf')
  assert.equal(state.loading, false)
  assert.equal(state.artifact.id, '/copies/new/next.pdf')
  assert.equal(state.source, undefined)
  await state.act('reveal')
  assert.deepEqual(actions.at(-1), ['/copies/new/next.pdf', 'reveal'])
})
