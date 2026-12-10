import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { buildMediaLibraryIndex } from '../../../packages/creative-canvas/src/media-library.ts'

const imageStudio = await readFile(new URL('../../../packages/creative-canvas/src/ui/ImageStudio.vue', import.meta.url), 'utf8')
const workbench = await readFile(new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasWorkbench.vue', import.meta.url), 'utf8')

test('quick-generation results without URLs still map into the library and refresh persisted entries', () => {
  assert.match(imageStudio, /const imageUrl = \(variant: 'thumb' \| 'full'\) => `studio-img:\/\/i\/\$\{encodeURIComponent\(entry\.id\)\}\/\$\{variant\}`/)
  assert.match(imageStudio, /await Promise\.all\(\[loadLibrary\(\), loadFolders\(\)\]\)/)
  assert.match(imageStudio, /if \(mutationVersion === libraryMutationVersion\)/)
})

test('canvas-generated media carries the project name into the shared library folders', () => {
  assert.match(imageStudio, /const projectFolder = opts\?\.canvas \? canvasWorkbench\.value\?\.getProjectFolder\(opts\.canvas\.projectId\) : undefined/)
  assert.match(imageStudio, /folder: req\.folder \|\| projectFolder \|\| undefined/)
  assert.match(workbench, /folder: binding\.project\.title\.trim\(\)\.slice\(0, 160\) \|\| undefined/)
  assert.match(workbench, /folder: job\.folder \|\| getProjectFolder\(job\.projectId\)/)
})

const entries = [
  { id: 'project-image', folder: 'Mixed', thumbUrl: 'project-image-thumb' },
  { id: 'root-image', thumbUrl: 'root-image-thumb' }
]
const media = [
  { id: 'mixed-video', kind: 'video', origin: 'generated', folder: 'Mixed', src: 'mixed-video.mp4' },
  { id: 'mixed-audio', kind: 'audio', origin: 'generated', folder: 'Mixed', src: 'mixed-audio.mp3' },
  { id: 'video-only', kind: 'video', origin: 'generated', folder: ' Video ', src: 'video-only.mp4' },
  { id: 'audio-only', kind: 'audio', origin: 'generated', folder: 'Audio', src: 'audio-only.mp3' },
  { id: 'photo-only', kind: 'image', origin: 'imported', folder: 'Photos', src: 'photo-only.png' },
  { id: 'root-audio', kind: 'audio', origin: 'imported', src: 'root-audio.wav' }
]
const persistedFolders = ['Empty', 'Mixed']

function folderCounts (index) {
  return Object.fromEntries(index.folderCards.map(({ name, count }) => [name, count]))
}

test('unfiltered library includes empty and media-only folders, with total counts', () => {
  const index = buildMediaLibraryIndex(entries, media, persistedFolders, 'all')
  assert.deepEqual(folderCounts(index), { Audio: 1, Empty: 0, Mixed: 3, Photos: 1, Video: 1 })
  assert.deepEqual(index.entriesByFolder.get(null).map(entry => entry.id), ['root-image'])
  assert.deepEqual(index.mediaByFolder.get(null).map(asset => asset.id), ['root-audio'])
  assert.deepEqual(index.mediaByFolder.get('Video').map(asset => asset.id), ['video-only'])
})

test('type filters use matching contents for folder visibility, counts and covers', () => {
  for (const [kind, expected] of [
    ['video', { Mixed: 1, Video: 1 }],
    ['audio', { Audio: 1, Mixed: 1 }],
    ['image', { Mixed: 1, Photos: 1 }]
  ]) {
    const index = buildMediaLibraryIndex(entries, media, persistedFolders, kind)
    assert.deepEqual(folderCounts(index), expected)
    assert.deepEqual(index.allFolderNames, ['Audio', 'Empty', 'Mixed', 'Photos', 'Video'])
    assert.ok(index.matchingMedia.every(asset => asset.kind === kind))
    const mixed = index.folderCards.find(folder => folder.name === 'Mixed')
    if (kind === 'image') {
      assert.deepEqual(mixed.covers, ['project-image-thumb'])
      assert.deepEqual(index.folderCards.find(folder => folder.name === 'Photos').covers, ['photo-only.png'])
      assert.equal(index.mediaByFolder.has('Mixed'), false)
      assert.equal(index.entriesByFolder.get('Mixed')[0].id, 'project-image')
    } else {
      assert.deepEqual(mixed.covers, [])
      assert.deepEqual(index.matchingEntries, [])
      assert.deepEqual(index.mediaByFolder.get('Mixed').map(asset => asset.id), [`mixed-${kind}`])
    }
  }
})

test('a folder is hidden when its last matching asset disappears', () => {
  const remaining = media.filter(asset => asset.id !== 'mixed-video')
  const index = buildMediaLibraryIndex(entries, remaining, persistedFolders, 'video')
  assert.deepEqual(folderCounts(index), { Video: 1 })
  assert.ok(index.allFolderNames.includes('Mixed'))
})
