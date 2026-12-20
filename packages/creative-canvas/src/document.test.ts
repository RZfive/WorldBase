import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CANVAS_PROJECTS_STORAGE_KEY,
  CANVAS_PROJECTS_STORAGE_VERSION,
  createNode,
  createProject,
  readProjects,
  writeProjects,
} from './document.ts'
import type { CanvasNode, CanvasProject } from './document.ts'
import { DEFAULT_DIRECTOR_POSE, MAX_DIRECTOR_STATE_LENGTH, readDirectorScene } from './director-scene.ts'

class MemoryStorage {
  values = new Map<string, string>()
  failWrites = false

  get length (): number {
    return this.values.size
  }

  clear (): void {
    this.values.clear()
  }

  getItem (key: string): string | null {
    return this.values.get(key) ?? null
  }

  key (index: number): string | null {
    return [...this.values.keys()][index] ?? null
  }

  removeItem (key: string): void {
    this.values.delete(key)
  }

  setItem (key: string, value: string): void {
    if (this.failWrites) throw new Error('Quota exceeded')
    this.values.set(key, value)
  }
}

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
let storage: MemoryStorage

function installStorage (value: unknown): void {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value,
  })
}

function storeRaw (
  projects: unknown,
  version: unknown = CANVAS_PROJECTS_STORAGE_VERSION,
): void {
  storage.setItem(
    CANVAS_PROJECTS_STORAGE_KEY,
    JSON.stringify({ version, projects }),
  )
}

function validNode (
  id: string,
  title = id,
  fields: Partial<CanvasNode> = {},
): CanvasNode {
  return {
    id,
    kind: 'note',
    title,
    x: 0,
    y: 0,
    width: 200,
    height: 120,
    ...fields,
  }
}

function projectWith (
  id: string,
  nodes: CanvasNode[],
  edges: CanvasProject['edges'] = [],
): CanvasProject {
  return {
    id,
    title: id,
    nodes,
    edges,
    updatedAt: '2026-01-02T03:04:05.000Z',
    revision: 1,
  }
}

beforeEach(() => {
  storage = new MemoryStorage()
  installStorage(storage)
})

after(() => {
  if (originalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalStorage)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('readProjects resolves storage lazily and tolerates no storage', () => {
  Reflect.deleteProperty(globalThis, 'localStorage')
  assert.deepEqual(readProjects(), [])
  assert.doesNotThrow(() => writeProjects([]))
})

test('a director timeline retains complete JSON beyond the ordinary text limit', () => {
  const objects = Array.from({ length: 32 }, (_, index) => ({ id: `object-${index}-${'a'.repeat(22)}`, kind: 'box', position: [0, 0.5, 0] }))
  const state = JSON.stringify({ objects, pose: DEFAULT_DIRECTOR_POSE, duration: 30,
    keyframes: Array.from({ length: 24 }, (_, time) => ({ time, pose: DEFAULT_DIRECTOR_POSE,
      objects: Object.fromEntries(objects.map(object => [object.id, [time, 0.5, 2]])) })) })
  assert.ok(state.length > 20_000 && state.length <= MAX_DIRECTOR_STATE_LENGTH)
  const project = createProject('Timeline')
  project.nodes.push(createNode('director', 'Director', { x: 0, y: 0 }, { directorState: state }))
  writeProjects([project])
  const saved = readProjects()[0].nodes[0].directorState
  assert.equal(saved, state)
  assert.equal(readDirectorScene(saved).keyframes?.length, 24)
  assert.equal(createNode('director', 'Over budget', { x: 0, y: 0 }, { directorState: 'x'.repeat(MAX_DIRECTOR_STATE_LENGTH + 1) }).directorState, undefined)
})

test('saved conversation turns retain Markdown and validated operation details', () => {
  const project = projectWith('project-1', [])
  storeRaw([{ ...project, conversation: [
    { id: 'old-turn', prompt: 'An older turn', reply: 'No tool record' },
    { id: 'new-turn', prompt: '> Stage an opening shot', reply: '**Shot ready**', scope: 'Opening', operations: [
      { id: 'node-created', label: 'Create node', state: 'done', nodeId: 'node-1', detail: 'Opening shot', startedAt: 1000, endedAt: 2500, rawArgs: 'drop this' },
      { id: 'node-created', label: 'Duplicate', state: 'done' },
      { id: 'invalid', label: 'Invalid status', state: 'unknown' },
    ] },
  ] }])
  const [first, second] = readProjects()[0].conversation!
  assert.equal(first.operations, undefined)
  assert.equal(second.prompt, '> Stage an opening shot')
  assert.equal(second.reply, '**Shot ready**')
  assert.deepEqual(second.operations, [{
    id: 'node-created', label: 'Create node', state: 'done', nodeId: 'node-1', detail: 'Opening shot', startedAt: 1000, endedAt: 2500,
  }])
})

test('missing, empty, corrupt, and mismatched storage read as empty', () => {
  assert.deepEqual(readProjects(), [])

  storage.setItem(CANVAS_PROJECTS_STORAGE_KEY, '')
  assert.deepEqual(readProjects(), [])

  storage.setItem(CANVAS_PROJECTS_STORAGE_KEY, '{not-json')
  assert.deepEqual(readProjects(), [])

  storeRaw([projectWith('old', [])], CANVAS_PROJECTS_STORAGE_VERSION + 1)
  assert.deepEqual(readProjects(), [])
})

test('round trip preserves validated project, node, and edge data', () => {
  const first = createProject('  First project  ')
  const second = createProject('Second project')
  first.revision = 7
  first.updatedAt = '2026-04-05T06:07:08.000Z'
  first.nodes = [
    createNode('image', '  Hero image  ', { x: 10, y: 20 }, {
      assetId: 'asset-1',
      src: 'https://cdn.example.test/hero.png',
      mime: 'image/png',
      status: 'success',
      prompt: '  Warm product photo  ',
      model: 'image-model',
      providerId: 'provider-1',
      jobId: 'job-1',
    }),
    createNode('video', 'Result video', { x: 400, y: 20 }),
  ]
  first.edges = [{
    id: 'edge-1',
    from: first.nodes[0].id,
    to: first.nodes[1].id,
    role: 'first-frame',
  }]

  writeProjects([first, second])

  assert.deepEqual(readProjects(), [first, second])
})

test('older projects retain their media, storyboard, edits and conversation after retiring guide metadata', () => {
  const project = projectWith('harbor', [
    validNode('note', 'Harbor', { text: 'A boat arrives. Cut on motion.' }),
    validNode('frame', 'Opening', { kind: 'image', assetId: 'still', src: 'studio-img://i/still/full' }),
    validNode('clip', 'Arrival', { kind: 'video', sourceId: 'frame', prompt: 'Track the boat',
      status: 'success', jobId: 'video-1', src: 'creative-video://video/video-1/source' }),
    validNode('board', 'Shots', { kind: 'sequence' }),
    validNode('edit', 'Rough cut', { kind: 'sequence', timeline: true, mix: { aspect: '9:16', volume: .4, musicId: undefined } }),
    validNode('film', 'Export', { kind: 'video', assetId: 'rendered' }),
  ], [
    { id: 'style', from: 'note', to: 'frame', role: 'style' },
    { id: 'input', from: 'frame', to: 'clip', role: 'first-frame' },
    { id: 'shot', from: 'clip', to: 'board', role: 'sequence' },
    { id: 'cut', from: 'clip', to: 'edit', role: 'sequence', cut: { start: 1, end: 4 } },
    { id: 'export', from: 'edit', to: 'film', role: 'render' },
  ])
  storeRaw([{ ...project, conversation: [{ id: 'turn', prompt: 'Create a shot', reply: 'Ready' }], guide: {
    brief: 'A short film', concept: 'A boat arrives.', edit: 'Cut on motion.', aspect: '9:16',
    noteId: 'note', boardId: 'board', timelineId: 'edit',
    steps: [{ kind: 'video', nodeId: 'clip', shot: 1, duration: 4, why: 'Show the boat', check: 'Check framing' }],
  } }])
  const [saved] = readProjects()
  assert.equal('guide' in saved, false)
  assert.deepEqual(saved.nodes, project.nodes)
  assert.deepEqual(saved.edges, project.edges)
  assert.equal(saved.conversation?.[0].reply, 'Ready')
  assert.ok(writeProjects([saved]))
  assert.deepEqual(readProjects(), [saved])
})

test('read drops invalid items and normalizes surviving entities', () => {
  const first = validNode('first', ' First ')
  const zeroSize = validNode('zero', 'Zero', { width: 0, height: 0 })
  const malformed = {
    id: 'malformed',
    title: '  Normalize me  ',
    nodes: [
      first,
      zeroSize,
      validNode('first', 'Duplicate node'),
      validNode('bad-kind', 'Bad kind', { kind: 'other' as CanvasNode['kind'] }),
      validNode('bad-size', 'Bad size', { width: -1 }),
    ],
    edges: [
      { id: 'valid', from: 'first', to: 'zero', role: ' input ' },
      { id: 'dangling', from: 'first', to: 'missing', role: 'input' },
      { id: 'self', from: 'first', to: 'first', role: 'input' },
      { id: 'duplicate-relation', from: 'first', to: 'zero', role: 'input' },
      { id: 'valid', from: 'zero', to: 'first', role: 'continuity' },
      { id: 'blank-role', from: 'first', to: 'zero', role: '   ' },
    ],
    updatedAt: 'not-a-date',
    revision: 2.5,
    camera: { x: 99 },
    selectedNodeId: 'first',
  }
  const duplicateProject = {
    ...malformed,
    nodes: [],
    edges: [],
  }

  storeRaw([malformed, duplicateProject, null, {}])
  const projects = readProjects()

  assert.equal(projects.length, 1)
  assert.equal(projects[0].title, 'Normalize me')
  assert.equal(projects[0].revision, 1)
  assert.ok(!Number.isNaN(Date.parse(projects[0].updatedAt)))
  assert.deepEqual(projects[0].nodes.map(node => node.id), ['first', 'zero'])
  assert.equal(projects[0].nodes[0].title, 'First')
  assert.ok(projects[0].nodes[1].width >= 80)
  assert.ok(projects[0].nodes[1].height >= 60)
  assert.deepEqual(projects[0].edges, [{
    id: 'valid',
    from: 'first',
    to: 'zero',
    role: 'input',
  }])
  assert.equal('camera' in projects[0], false)
  assert.equal('selectedNodeId' in projects[0], false)
})

test('duplicate project ids keep the first valid project', () => {
  const first = projectWith('same', [validNode('a')])
  first.title = 'First'
  const second = projectWith('same', [validNode('b')])
  second.title = 'Second'

  storeRaw([first, second])
  const projects = readProjects()

  assert.equal(projects.length, 1)
  assert.equal(projects[0].title, 'First')
  assert.equal(projects[0].nodes[0].id, 'a')
})

test('src keeps only compact supported URLs', () => {
  const sources = {
    https: 'https://cdn.example.test/image.png',
    http: 'http://example.test/image.png',
    file: 'file:///tmp/image.png',
    blob: 'blob:https://example.test/123',
    studio: 'studio-img://i/image-1/full',
    video: 'creative-video://video/video-1/source',
    data: 'data:image/png;base64,AAAA',
    script: 'javascript:alert(1)',
    relative: '/tmp/image.png',
    giant: `https://example.test/${'a'.repeat(9_000)}`,
  }
  const nodes = Object.entries(sources).map(([id, src], index) =>
    validNode(id, id, { src, x: index * 10 })
  )

  storeRaw([projectWith('src-project', nodes)])
  const persisted = new Map(
    readProjects()[0].nodes.map(node => [node.id, node.src]),
  )

  assert.equal(persisted.get('https'), sources.https)
  assert.equal(persisted.get('http'), sources.http)
  assert.equal(persisted.get('file'), sources.file)
  assert.equal(persisted.get('studio'), sources.studio)
  assert.equal(persisted.get('video'), sources.video)
  assert.equal(persisted.get('blob'), undefined)
  assert.equal(persisted.get('data'), undefined)
  assert.equal(persisted.get('script'), undefined)
  assert.equal(persisted.get('relative'), undefined)
  assert.equal(persisted.get('giant'), undefined)
})

test('writeProjects safely ignores unavailable and quota-failing storage', () => {
  installStorage({
    getItem () {
      throw new Error('Storage unavailable')
    },
    setItem () {
      throw new Error('Storage unavailable')
    },
  })

  assert.deepEqual(readProjects(), [])
  assert.doesNotThrow(() => writeProjects([createProject('Unsaved')]))

  storage.failWrites = true
  installStorage(storage)
  assert.doesNotThrow(() => writeProjects([createProject('Quota')]))
})

test('createProject creates a fresh, uniquely identified empty project', () => {
  const first = createProject('  Board  ')
  const second = createProject('   ')
  const third = createProject('   ')

  assert.equal(first.title, 'Board')
  assert.equal(second.title, '未命名画布')
  assert.deepEqual(first.nodes, [])
  assert.deepEqual(first.edges, [])
  assert.equal(first.revision, 1)
  assert.equal(new Date(first.updatedAt).toISOString(), first.updatedAt)
  assert.notEqual(first.id, second.id)
  assert.notEqual(second.id, third.id)
})

test('audio URL, voice and group survive document reload', () => {
  const audio = createNode('audio', 'Narration', { x: -40, y: 12 }, { voice: 'nova', src: 'creative-audio://asset/example', mime: 'audio/mpeg' })
  audio.groupId = 'shot-group'
  const document = projectWith('example', [audio, validNode('shot', 'Shot', { groupId: 'shot-group' })])
  assert.equal(writeProjects([document]), true)
  assert.deepEqual(readProjects()[0].nodes, document.nodes)
})

test('an intentionally empty audio voice survives document reload', () => {
  const audio = createNode('audio', 'Narration', { x: 0, y: 0 }, { voice: '' })
  const document = projectWith('empty-voice', [audio])
  assert.equal(writeProjects([document]), true)
  assert.deepEqual(readProjects()[0].nodes, document.nodes)
  assert.equal(readProjects()[0].nodes[0].voice, '')
})

test('createNode uses kind-specific defaults and safely merges fields', () => {
  const note = createNode('note', 'Note', { x: 1, y: 2 })
  const image = createNode('image', 'Image', { x: 3, y: 4 })
  const video = createNode('video', 'Video', { x: 5, y: 6 })
  const director = createNode('director', 'Director', { x: 7, y: 8 })
  const sequence = createNode('sequence', 'Sequence', { x: 9, y: 10 })

  for (const node of [note, image, video, director, sequence]) {
    assert.ok(node.width >= 80)
    assert.ok(node.height >= 60)
  }
  assert.notDeepEqual(
    [note.width, note.height],
    [image.width, image.height],
  )

  const merged = createNode('image', 'Merged', { x: 20, y: 30 }, {
    prompt: '  Generate a hero  ',
    model: 'model-1',
    providerId: 'provider-1',
    jobId: 'job-1',
    sourceId: 'source-1',
    status: 'queued',
    width: 500,
    height: 300,
    src: 'https://example.test/a.png',
  })

  assert.equal(merged.width, 500)
  assert.equal(merged.height, 300)
  assert.equal(merged.prompt, 'Generate a hero')
  assert.equal(merged.model, 'model-1')
  assert.equal(merged.providerId, 'provider-1')
  assert.equal(merged.jobId, 'job-1')
  assert.equal(merged.sourceId, 'source-1')
  assert.equal(merged.status, 'queued')
  assert.equal(merged.src, 'https://example.test/a.png')
})

test('createNode generated identity and position win; unsafe fields are stripped', () => {
  const node = createNode('note', '  Real title  ', {
    x: 1.6,
    y: -2.7,
  }, {
    id: 'caller-id',
    kind: 'video',
    title: 'Caller title',
    x: 9_999,
    y: 9_999,
    text: '  body  ',
    src: 'data:image/png;base64,AAAA',
  })

  assert.notEqual(node.id, 'caller-id')
  assert.equal(node.kind, 'note')
  assert.equal(node.title, 'Real title')
  assert.equal(node.x, 2)
  assert.equal(node.y, -3)
  assert.equal(node.text, 'body')
  assert.equal(node.src, undefined)
})

test('createNode clamps titles, coordinates, sizes, and invalid status', () => {
  const node = createNode('sequence', 'x'.repeat(1_000), {
    x: Number.MAX_VALUE,
    y: -Number.MAX_VALUE,
  }, {
    width: 0,
    height: 0,
    status: 'unknown' as CanvasNode['status'],
  })

  assert.equal(node.title.length, 160)
  assert.equal(node.x, 1_000_000_000)
  assert.equal(node.y, -1_000_000_000)
  assert.equal(node.width, 80)
  assert.equal(node.height, 60)
  assert.equal(node.status, undefined)

  const nonFinite = createNode('note', 'Finite', {
    x: Number.NaN,
    y: Number.POSITIVE_INFINITY,
  })
  assert.equal(nonFinite.x, 0)
  assert.equal(nonFinite.y, 0)
})

test('only sequence edges and nodes restore valid cut settings and output options', () => {
  const project = createProject('Sequence')
  const shot = createNode('video', 'Source', { x: 0, y: 0 })
  const sequence = createNode('sequence', 'Cut', { x: 1, y: 0 })
  const mix = { musicId: 9, aspect: 'invalid', volume: 2 }
  const cut = { start: -1, end: '7', muted: true, skipped: 'no' }
  storeRaw([{ ...project, nodes: [{ ...shot, mix }, { ...sequence, mix }], edges: [
    { id: 'first', from: shot.id, to: sequence.id, role: 'sequence', cut },
    { id: 'other', from: shot.id, to: sequence.id, role: 'reference', cut },
  ] }])
  const [saved] = readProjects()
  assert.deepEqual(saved.edges[0].cut, { muted: true })
  assert.equal(saved.edges[1].cut, undefined)
  assert.equal(saved.nodes[0].mix, undefined)
  assert.deepEqual(saved.nodes[1].mix, { aspect: '16:9', volume: 1, musicId: undefined })
})
