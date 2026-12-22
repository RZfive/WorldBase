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

const remote = {
  ...skill, id: 'mcp-skill:61636d65:skill://sales/weekly/SKILL.md', name: 'Report',
  mcp: { serverId: 'acme', serverName: 'Northwind', uri: 'skill://sales/weekly/SKILL.md', dynamic: false },
  readOnly: true
}

test('filters by origin and server, keeps namesakes distinct and follows MCP links once', async t => {
  const fixture = rendererFixture(t)
  let changed
  let list = [skill, remote]
  fixture.window.electronAPI = {
    listSkills: async () => list,
    onSkillsChanged: callback => { changed = callback },
    readSkillFile: () => assert.fail('A link must not read file contents automatically')
  }
  const { state } = fixture.mount(Manager, { initialSkillId: remote.id })
  await flush()
  assert.equal(state.expanded, remote.id)
  state.search = 'report'
  assert.deepEqual(state.sources.map(item => item.count), [2, 1, 1])
  state.source = 'local'
  assert.deepEqual(state.filteredSkills.map(row => row.id), [skill.id])
  state.source = 'mcp'
  for (const query of ['Report', 'Northwind', 'sales/weekly', 'render.py']) {
    state.search = query
    assert.deepEqual(state.filteredSkills.map(row => row.id), [remote.id])
  }
  state.expanded = ''
  changed()
  await flush()
  assert.equal(state.expanded, '')
  state.expanded = remote.id
  list = [skill]
  changed()
  await flush()
  assert.equal(state.expanded, '')
  assert.equal(state.filteredSkills.length, 0)
  state.resetFilters()
  assert.deepEqual(state.filteredSkills.map(row => row.id), [skill.id])
})

test('MCP Skills never use the local uninstall or reveal actions', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  fixture.window.electronAPI = {
    listSkills: async () => [remote],
    revealSkill: async id => { calls.push(id); return true },
    deleteSkill: async id => { calls.push(id); return true }
  }
  const { state } = fixture.mount(Manager)
  await flush()
  state.pendingRemoval = remote
  await state.removeSkill()
  await state.reveal(remote)
  assert.deepEqual(calls, [])
  await state.reveal(skill)
  assert.deepEqual(calls, [skill.id])
})

test('a local import clears a remote filter only on success, with feedback if a linked Skill disappears', async t => {
  const fixture = rendererFixture(t)
  let list = []
  fixture.window.electronAPI = {
    listSkills: async () => list,
    importSkills: async () => ({ imported: list, errors: [] })
  }
  const { state } = fixture.mount(Manager, { initialSkillId: remote.id })
  await flush()
  assert.equal(state.errors.length, 1)
  state.source = 'mcp'
  await state.install('file')
  assert.equal(state.source, 'mcp')
  list = [skill]
  await state.install('file')
  assert.equal(state.source, 'all')
  assert.equal(state.expanded, skill.id)
  assert.equal(state.errors.length, 0)
})

test('previews are on demand and stale file reads never replace a newer selection', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  const first = Promise.withResolvers()
  const retry = Promise.withResolvers()
  fixture.window.electronAPI = {
    readSkillFile: async (id, path) => {
      calls.push([id, path])
      if (calls.length === 1) return first.promise
      if (calls.length === 2) return '<b>Hello</b>'
      if (calls.length === 3) throw new Error('offline')
      return retry.promise
    }
  }
  const { state } = fixture.mount(Tree, { skill: remote, formatSize: String })
  assert.equal(calls.length, 0)
  const pending = state.readFile('SKILL.md')
  assert.equal(state.preview.state, 'loading')
  await state.readFile('scripts/render.py')
  assert.deepEqual(calls, [[remote.id, 'SKILL.md'], [remote.id, 'scripts/render.py']])
  first.resolve('out of date')
  await pending
  assert.equal(state.preview.path, 'scripts/render.py')
  assert.equal(state.preview.text, '<b>Hello</b>')
  await state.readFile('SKILL.md')
  assert.equal(state.preview.state, 'failed')
  const retrying = state.readFile('SKILL.md')
  state.closePreview()
  retry.resolve('too late')
  await retrying
  assert.equal(state.preview, undefined)
})
