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
