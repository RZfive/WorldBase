import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Settings = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotSettingsDialog.vue', import.meta.url))

async function mountSettings (t, value = {}, overrides = {}, events = {}) {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    discoverLocalAgents: async () => [
      { agentId: 'local_cli_codex', name: 'Codex CLI', version: '0.9', available: true },
      { agentId: 'local_cli_claude', name: 'Claude Code CLI', available: false }
    ],
    listProjects: async () => [{ id: 'project-a', name: 'Orders' }, { id: 'project-b', name: 'Returns' }],
    getMcpServers: async () => [{ id: 'ci', name: 'CI', enabled: true, transport: 'stdio' }],
    listSkills: async () => [{ id: 'qa', name: 'QA', description: 'Testing coverage' }],
    getComputerUsePermissions: async () => ({ granted: false }),
    getBotWorkspaceInfo: async goalId => ({
      goalId,
      rootPath: `/data/bot-workspaces/${goalId}`,
      entries: [],
      totalEntries: 0,
      truncated: false
    }),
    pickBotWorkspaceFiles: async () => ({ canceled: true, imported: [], skipped: [], failed: [] }),
    openBotWorkspaceFolder: async () => ({ ok: true }),
    ...overrides
  }
  const { state } = fixture.mount(Settings, { value, save: async () => {}, ...events })
  await flush()
  return state
}

test('Bot settings keep draft scope and counts across navigation, search and selected-only views', async t => {
  const initial = { targetProjectIds: ['project-b'], selectedSkillIds: ['qa'] }
  const state = await mountSettings(t, initial)
  assert.equal(state.page, 'mode')
  assert.equal(state.draft.authMode, 'strict')
  assert.deepEqual(state.counts, { access: 1, local: 1, integrations: 1 })
  state.navigate('access')
  state.draft.computerUseEnabled = true
  assert.equal(state.counts.access, 2)
  state.navigate('local')
  state.search = '  CODEX '
  assert.equal(state.filteredLists.length, 1)
  const agent = state.filteredLists[0].rows[0]
  assert.equal(agent.id, 'local_cli_codex')
  state.toggle('selectedLocalAgentIds', agent)
  assert.equal(state.counts.local, 2)
  state.search = ''
  state.selectedOnly = true
  assert.deepEqual(state.filteredLists.flatMap(group => group.rows.map(item => item.id)), ['local_cli_codex', 'project-b'])
  state.navigate('integrations')
  assert.equal(state.selectedOnly, false)
  state.search = 'Coverage'
  assert.deepEqual(state.filteredLists.map(group => group.key), ['selectedSkillIds'])
  state.search = 'missing'
  assert.equal(state.filteredLists.length, 0)
  state.clearFilters()
  assert.equal(state.filteredLists.length, 2)
  state.navigate('local')
  assert.deepEqual(state.draft.selectedLocalAgentIds, ['local_cli_codex'])
  assert.deepEqual(initial, { targetProjectIds: ['project-b'], selectedSkillIds: ['qa'] })
})

test('Bot skills need their source server and save the selected manifest version', async t => {
  const uri = 'skill://team/review/SKILL.md'
  const id = 'mcp-skill:6369:' + uri
  const revision = 'sha256:' + 'b'.repeat(64)
  const mcp = { serverId: 'ci', serverName: 'CI', uri, revision, dynamic: false }
  const state = await mountSettings(t, {}, {
    listSkills: async () => [
      { id, name: 'review', mcp },
      { id: 'live', name: 'review', mcp: { ...mcp, dynamic: true, revision: '' } }
    ]
  })
  state.navigate('integrations')
  const rows = key => state.filteredLists.find(list => list.key === key).rows
  const remote = () => rows('selectedSkillIds')[0]
  assert.equal(rows('selectedSkillIds').length, 1)
  assert.equal(remote().unavailable, true)
  state.toggle('selectedSkillIds', remote())
  assert.deepEqual(state.draft.selectedSkillIds, [])
  state.toggle('selectedMcpServerIds', rows('selectedMcpServerIds')[0])
  assert.match(remote().name, /review · MCP · CI/)
  state.toggle('selectedSkillIds', remote())
  assert.deepEqual(state.draft.selectedSkillIds, [id + '#' + revision])
})

test('Bot settings restore and save the selected permission mode', async t => {
  const saved = []
  const state = await mountSettings(t, { authMode: 'review' }, {}, {
    save: async patch => saved.push(patch.authMode)
  })
  assert.equal(state.draft.authMode, 'review')
  state.draft.authMode = 'auto'
  await state.commit()
  assert.deepEqual(saved, ['auto'])
})

test('Bot resources preserve missing selections on a failed load and retry without losing edits', async t => {
  let attempts = 0
  const state = await mountSettings(t, { selectedSkillIds: ['a', 'removed'] }, {
    listSkills: async () => {
      if (!attempts++) throw new Error('offline')
      return [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
    }
  })
  state.navigate('integrations')
  assert.equal(state.failed.selectedSkillIds, true)
  assert.deepEqual(state.draft.selectedSkillIds, ['a', 'removed'])
  state.draft.successCriteria = 'Build passes'
  state.refreshPage()
  state.refreshPage()
  await flush()
  assert.equal(attempts, 2)
  assert.equal(state.failed.selectedSkillIds, false)
  assert.equal(state.draft.successCriteria, 'Build passes')
  const missing = state.filteredLists.find(group => group.key === 'selectedSkillIds').rows.find(item => item.id === 'removed')
  assert.equal(missing.unavailable, true)
  state.toggle('selectedSkillIds', missing)
  state.toggle('selectedSkillIds', missing)
  assert.deepEqual(state.draft.selectedSkillIds, ['a'])
})

test('Bot workspace page loads flattened files for an existing Bot and opens its folder', async t => {
  let loaded = 0
  const opened = []
  const state = await mountSettings(t, { id: 'goal-1' }, {
    getBotWorkspaceInfo: async goalId => {
      loaded++
      return {
        goalId,
        rootPath: '/data/bot-workspaces/goal-1',
        entries: [
          {
            name: 'docs', path: 'docs', type: 'directory',
            children: [{ name: 'brief.md', path: 'docs/brief.md', type: 'file', size: 1536 }]
          },
          { name: 'notes.txt', path: 'notes.txt', type: 'file', size: 12 }
        ],
        totalEntries: 3,
        truncated: false
      }
    },
    openBotWorkspaceFolder: async goalId => { opened.push(goalId); return { ok: true } }
  })
  assert.equal(state.goalId, 'goal-1')
  assert.equal(loaded, 0)
  state.navigate('workspace')
  await flush()
  assert.equal(loaded, 1)
  assert.equal(state.workspace.rootPath, '/data/bot-workspaces/goal-1')
  assert.deepEqual(state.workspaceRows.map(({ entry, depth }) => [entry.path, depth]), [
    ['docs', 0], ['docs/brief.md', 1], ['notes.txt', 0]
  ])
  assert.equal(state.formatFileSize(1536), '1.5 KB')
  await state.openWorkspaceFolder()
  assert.deepEqual(opened, ['goal-1'])
  assert.equal(state.workspaceError, '')
})

test('Bot workspace page waits for creation before loading or opening a folder', async t => {
  let loaded = 0
  const state = await mountSettings(t, {}, {
    getBotWorkspaceInfo: async () => { loaded++; throw new Error('should not load') }
  })
  state.navigate('workspace')
  await flush()
  assert.equal(state.goalId, '')
  assert.equal(loaded, 0)
  assert.equal(state.workspace, null)
  await state.openWorkspaceFolder()
  await state.importWorkspaceFiles()
  assert.equal(state.workspace, null)
  assert.equal(loaded, 0)
})

test('Bot workspace import reports added, skipped and failed files', async t => {
  const info = entries => ({
    goalId: 'goal-2', rootPath: '/data/bot-workspaces/goal-2', entries, totalEntries: entries.length, truncated: false
  })
  const state = await mountSettings(t, { id: 'goal-2' }, {
    getBotWorkspaceInfo: async () => info([]),
    pickBotWorkspaceFiles: async () => ({
      canceled: false,
      info: info([{ name: 'a.txt', path: 'a.txt', type: 'file', size: 3 }]),
      imported: ['a.txt'],
      skipped: ['b.txt'],
      failed: [{ name: 'c.txt', error: 'denied' }]
    })
  })
  state.navigate('workspace')
  await flush()
  await state.importWorkspaceFiles()
  assert.equal(state.workspace.totalEntries, 1)
  assert.equal(state.workspaceNotice, '已添加 1 个文件。 1 个文件已跳过。')
  assert.match(state.workspaceError, /添加文件失败.*c\.txt: denied/)
})

test('Bot workspace load failures can be retried and open errors are surfaced', async t => {
  let attempts = 0
  const state = await mountSettings(t, { id: 'goal-3' }, {
    getBotWorkspaceInfo: async goalId => {
      if (!attempts++) throw new Error('offline')
      return { goalId, rootPath: '/data/bot-workspaces/goal-3', entries: [], totalEntries: 0, truncated: false }
    },
    openBotWorkspaceFolder: async () => ({ ok: false, error: 'denied' })
  })
  state.navigate('workspace')
  await flush()
  assert.equal(state.workspaceFailed, true)
  await state.loadWorkspace(true)
  assert.equal(state.workspaceFailed, false)
  assert.equal(state.workspace.rootPath, '/data/bot-workspaces/goal-3')
  await state.openWorkspaceFolder()
  assert.match(state.workspaceError, /无法打开文件夹.*denied/)
})

test('Bot settings prevent duplicate saves and stay open for correction after rejection', async t => {
  const saving = Promise.withResolvers()
  const saves = []
  let closed = 0
  const state = await mountSettings(t, {}, {}, {
    save: async patch => {
      saves.push(structuredClone(patch))
      if (saves.length === 1) await saving.promise
    },
    onClose: () => { closed++ }
  })
  state.draft.keepAppOpen = true
  const first = state.commit()
  await state.commit()
  assert.equal(saves.length, 1)
  saving.reject(new Error('Unable to save'))
  await first
  assert.equal(state.error, 'Unable to save')
  assert.equal(closed, 0)
  assert.equal(state.draft.keepAppOpen, true)
  await state.commit()
  assert.equal(state.error, '')
  assert.equal(closed, 1)
  assert.equal(saves[1].keepAppOpen, true)
})
