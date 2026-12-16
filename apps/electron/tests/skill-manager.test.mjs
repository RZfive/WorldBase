import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Manager = await loadSetupComponent(new URL('../src/renderer/components/settings/SkillManager.vue', import.meta.url))
const Tree = await loadSetupComponent(new URL('../src/renderer/components/settings/SkillFileTree.vue', import.meta.url))
const skill = {
  id: 'weekly', name: 'Report', description: 'Weekly update', entryFile: 'SKILL.md', tools: ['Read'], scripts: [],
  files: ['assets/templates/brief.xlsx', 'scripts/render.py', 'SKILL.md'].map(relativePath => ({ relativePath }))
}

test('install selects the requested picker, prevents duplicates and retains partial failures', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  const pending = Promise.withResolvers()
  let list = []
  fixture.window.electronAPI = {
    listSkills: async () => list,
    importSkills: async kind => {
      calls.push(kind)
      if (kind === 'folder') return pending.promise
      return { imported: [], errors: [] }
    }
  }
  const { state } = fixture.mount(Manager)
  await flush()
  const installing = state.install('folder')
  await state.install('folder')
  assert.equal(state.busy, true)
  list = [skill]
  pending.resolve({ imported: [skill], errors: [{ source: 'bad', message: 'Invalid YAML' }] })
  await installing
  assert.equal(state.expanded, skill.id)
  assert.match(state.errors[0], /bad.*YAML/)
  assert.equal(state.busy, false)
  for (const query of [' repORT ', 'weekly', 'Read', 'brief.XLSX']) {
    state.search = query
    assert.equal(state.filteredSkills.length, 1)
  }
  state.search = 'absent'
  assert.equal(state.filteredSkills.length, 0)
  await state.install('file')
  assert.deepEqual(calls, ['folder', 'file'])
  assert.equal(state.search, 'absent')
  assert.equal(state.expanded, skill.id)
  assert.equal(state.status, '')
})

test('native changes refresh the list and only a confirmed uninstall removes a Skill', async t => {
  const fixture = rendererFixture(t)
  let changed
  let list = []
  const deleted = []
  fixture.window.electronAPI = {
    listSkills: async () => list,
    onSkillsChanged: callback => { changed = callback; return () => { changed = null } },
    deleteSkill: async id => { deleted.push(id); list = []; return true }
  }
  const { app, state } = fixture.mount(Manager)
  await flush()
  list = [skill]
  changed()
  await flush()
  assert.equal(state.skills[0].id, skill.id)
  state.expanded = skill.id
  await state.removeSkill()
  assert.deepEqual(deleted, [])
  state.pendingRemoval = skill
  await state.removeSkill()
  assert.deepEqual(deleted, [skill.id])
  assert.equal(state.expanded, '')
  assert.equal(state.skills.length, 0)
  app.unmount()
  assert.equal(changed, null)
})

test('file tree puts the entry first and folds branches without losing nested state', t => {
  const fixture = rendererFixture(t)
  const { state } = fixture.mount(Tree, { skill, formatSize: String })
  const paths = () => state.rows.map(row => row.path)
  assert.deepEqual(paths(), ['SKILL.md', 'assets', 'assets/templates', 'assets/templates/brief.xlsx', 'scripts', 'scripts/render.py'])
  state.toggle('assets/templates')
  state.toggle('assets')
  assert.deepEqual(paths(), ['SKILL.md', 'assets', 'scripts', 'scripts/render.py'])
  state.toggle('assets')
  assert.ok(paths().includes('assets/templates'))
  assert.ok(!paths().includes('assets/templates/brief.xlsx'))
})
