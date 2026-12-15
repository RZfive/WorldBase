import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createNode, createProject } from './document.ts'
import { addProjectAssets, nextProjectTitle, projectTitleFromMedia, summarizeProjects, visibleProjects } from './project-library.ts'
import { createStarterProject, studioStarters } from './studio-starters.ts'
import { appendShot, link } from './storyboard.ts'

test('untitled projects get the first available name even if the saved list is unordered', () => {
  const existing = ['未命名项目 2', '未命名项目 4', '未命名项目', '未命名项目 6'].map(title => ({ title }))
  assert.equal(nextProjectTitle('未命名项目', existing), '未命名项目 3')
  assert.equal(nextProjectTitle('海岸', existing), '海岸')
})

test('covers prefer lightweight library images or resolved local assets and fall back to video', () => {
  const project = createProject('A')
  const board = createNode('sequence', 'Shots', { x: 700, y: 0 })
  project.nodes.push(board)
  const video = appendShot(project, board, 'Sea', 'Long shot')
  video.src = 'creative-video://v/coast'
  const other = createNode('sequence', 'Alternate', { x: 700, y: 400 })
  project.nodes.push(other)
  project.edges.push(link(video.id, other.id, 'sequence'))
  const [summary] = summarizeProjects([project], [])
  assert.equal(summary.shots, 1)
  assert.equal(summary.sequences, 2)
  assert.equal(summary.excerpt, 'Long shot')
  assert.deepEqual(summary.cover, { kind: 'video', src: video.src })
  const [image] = addProjectAssets(project, [{ kind: 'image', title: 'Shore', assetId: 'a' }])
  assert.deepEqual(summarizeProjects([project], [{ id: 'a', src: 'blob:coast' }])[0].cover, { kind: 'image', src: 'blob:coast' })
  image.src = 'studio-img://i/a/full'
  assert.equal(summarizeProjects([project], [])[0].cover?.src, 'studio-img://i/a/thumb')
  assert.equal(image.src, 'studio-img://i/a/full')
})

test('an edit with repeated clips is not counted or labelled as a storyboard', () => {
  const project = createProject('Edit')
  const edit = createNode('sequence', 'Edit 1', { x: 0, y: 0 }, { timeline: true })
  project.nodes.push(edit)
  const [clip] = addProjectAssets(project, [{ kind: 'video', title: 'Shore', src: 'creative-video://v/coast' }])
  project.edges.push(link(clip.id, edit.id, 'sequence'), link(clip.id, edit.id, 'sequence'))
  const [summary] = summarizeProjects([project], [])
  assert.equal(summary.lead, 'timeline')
  assert.equal(summary.sequences, 0)
  assert.equal(summary.shots, 0)
})

test('pinning, numeric sorting and filtered project lists preserve source order', () => {
  const projects = ['Shot 10', 'Shot 9', 'A', 'Shot 2'].map(createProject)
  const summaries = summarizeProjects(projects, [])
  summaries.forEach((item, i) => { item.updatedAt = i + 1 })
  summaries[1].shots = 8
  const pins = [summaries[0].id]
  assert.deepEqual(visibleProjects(summaries, ' shOT ', 'name', pins, 'en').map(p => p.title), ['Shot 10', 'Shot 2', 'Shot 9'])
  assert.equal(visibleProjects(summaries, '', 'updated', [], 'zh-CN')[0].title, 'Shot 2')
  assert.equal(visibleProjects(summaries, '', 'shots', [], 'zh-CN')[0].title, 'Shot 9')
  assert.deepEqual(summaries.map(p => p.title), projects.map(p => p.title))
})

test('batch additions stay together and clear existing nodes without changing their positions', () => {
  const project = createProject('Studio')
  const original = createNode('note', 'Before', { x: 1700, y: -270 })
  project.nodes.push(original)
  const items = addProjectAssets(project, Array.from({ length: 11 }, (_, i) => ({ kind: 'image', assetId: 'img-' + i, title: 'Frame ' + i })))
  assert.equal(project.nodes.length, 12)
  assert.deepEqual(addProjectAssets(project, []), [])
  for (const item of items) {
    assert.ok(item.x > original.x + original.width)
    assert.ok(items.every(other => item === other || other.x + other.width <= item.x || item.x + item.width <= other.x ||
      other.y + other.height <= item.y || item.y + item.height <= other.y))
  }
  assert.equal(original.x, 1700)
})

test('bundled samples create editable local shot lists with one reference and no generation jobs', async () => {
  for (const zh of [true, false]) {
    const samples = studioStarters(zh)
    assert.equal(new Set(samples.map(item => item.id)).size, 4)
    for (const sample of samples) {
      const image = await readFile(new URL(sample.image))
      assert.ok(image.length > 10_000)
      assert.equal(image.readUInt16BE(0), 0xffd8)
      const project = createStarterProject(sample, sample.title, 'local-poster')
      const clips = project.nodes.filter(node => node.kind === 'video')
      assert.equal(clips.length, sample.shots.length)
      assert.deepEqual(clips.map(clip => clip.prompt), sample.shots.map(shot => shot.action))
      assert.deepEqual(clips.map(clip => clip.video?.motion), sample.shots.map(shot => shot.motion))
      assert.deepEqual(clips.map(clip => clip.video?.duration), sample.shots.map(shot => shot.seconds))
      assert.ok(project.nodes.every(node => !node.jobId && !node.src))
      const first = project.nodes.find(node => node.assetId === 'local-poster')
      assert.equal(clips[0].sourceId, first?.id)
      assert.equal(project.edges.filter(e => e.role === 'first-frame' && e.to === clips[0].id).length, 1)
    }
  }
})


test('names suggested from assets keep sentence endings and version numbers', () => {
  assert.equal(projectTitleFromMedia('A dry summer. First rain at sunset.'), 'A dry summer. First rain at sunset.')
  assert.equal(projectTitleFromMedia('  海上旅人 v1.6.MOV  '), '海上旅人 v1.6')
  assert.equal(projectTitleFromMedia('旅人.mp4 字幕'), '旅人.mp4 字幕')
  assert.equal(projectTitleFromMedia('开场配乐.flac'), '开场配乐')
})
