import assert from 'node:assert/strict'
import test from 'node:test'
import { createChatWorkspaceOptionsState } from '../src/renderer/components/chat/panel/workspace-options-state.ts'
import { rendererFixture } from './helpers/renderer-fixture.mjs'

test('chat binds the selected MCP manifest and ignores stale refreshes', async t => {
  const fixture = rendererFixture(t)
  const uri = 'skill://team/review/SKILL.md'
  const id = 'mcp-skill:61:' + uri
  const revision = 'sha256:' + '1'.repeat(64)
  const local = { id: 'local', name: 'review' }
  const remote = { id, name: 'review', mcp: { uri, revision } }
  const selections = []
  const availableSkills = { value: [] }
  const activeSkillIds = { value: new Set() }
  const state = createChatWorkspaceOptionsState({ activeSkillIds, availableSkills })
  let catalog = [local, remote]
  fixture.window.electronAPI = {
    listSkills: async () => catalog,
    setActiveSkills: async ids => selections.push(ids)
  }
  await state.loadSkills()
  state.selectAllSkills()
  assert.deepEqual(selections.at(-1), [local.id, id + '#' + revision])

  const stale = Promise.withResolvers()
  catalog = stale.promise
  const previous = state.loadSkills()
  catalog = [local, { ...remote, mcp: { uri, revision: 'sha256:' + '2'.repeat(64) } }]
  await state.loadSkills()
  stale.resolve([local, remote])
  await previous
  assert.equal(availableSkills.value, catalog)
  assert.deepEqual([...activeSkillIds.value], [local.id])
  assert.deepEqual(selections.at(-1), [local.id])
  state.toggleSkill(id)
  assert.equal(selections.at(-1)[1], id + '#' + catalog[1].mcp.revision)
  catalog = [local]
  await state.loadSkills()
  assert.deepEqual(selections.at(-1), [local.id])
})
