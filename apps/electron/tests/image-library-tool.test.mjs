import assert from 'node:assert/strict'
import test from 'node:test'
import { imageLibraryTool } from '../electron/main-process/ai/image-library-tool.ts'

function fixture () {
  const controller = new AbortController()
  const writes = []
  const queries = []
  const image = {
    id: 'im-1', createdAt: '2026-01-01T00:00:00Z', folder: '封面', tags: ['海报', '/private/tag'],
    file: '/private/source.png', dataUrl: 'private', prompt: 'private', model: 'private',
    meta: { mode: 'edit', width: 1920, height: 1080, negativePrompt: 'private', sourceImageFileNames: ['private'] }
  }
  const client = {
    studioLibraryQuery: async query => {
      queries.push(query)
      return { images: [image, { id: '/private/id' }], total: 2, nextOffset: null }
    },
    studioLibraryListFolders: async () => [
      { name: '封面', count: 1, coverImageIds: ['private'] }, { name: '空', count: 0 }, { name: '/private/folder', count: 1 }
    ],
    studioLibraryListTags: async () => ['海报', '草稿', 'file:///private'],
    studioLibrarySetTags: async (id, tags) => { writes.push(['tags', id, tags]); return { updated: id === image.id } },
    studioLibrarySetFolder: async (ids, folder) => { writes.push(['move', ids, folder]); return { updated: 1 } },
    studioLibraryCreateFolder: async folder => { writes.push(['create', folder]); return [] },
    studioLibraryRenameFolder: async (name, next) => { writes.push(['rename', name, next]); return { updated: 0 } },
    studioLibraryDeleteFolder: async folder => { writes.push(['remove', folder]); return { updated: 0 } }
  }
  const tool = imageLibraryTool({
    selectedRustProjectClient: async () => client,
    signal: controller.signal,
    changed: () => writes.push('refresh')
  })
  return { client, image, writes, queries, call: tool.handler, controller }
}

test('Studio metadata queries omit prompts, source data, file names and path-like labels', async () => {
  const { call, queries, image, client } = fixture()
  const list = await call({ action: 'list', search: '海报', tags: ['设计', '设计'], offset: 2 })
  assert.deepEqual(queries[0], { folder: '*', search: '海报', tags: ['设计'], offset: 2, limit: 20 })
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].imageId, image.id)
  assert.deepEqual(list.items[0].tags, ['海报'])
  assert.equal(list.items[0].tagsOmitted, true)
  const folders = await call({ action: 'folders' })
  assert.deepEqual(folders.folders, [{ name: '封面', count: 1 }, { name: '空', count: 0 }])
  assert.deepEqual(folders.tags, ['海报', '草稿'])
  assert.equal((await call({ action: 'folders', limit: 1 })).nextOffset, 1)
  client.studioLibraryQuery = async ({ offset }) => offset === 0
    ? { images: [{ id: 'unrelated' }], nextOffset: 1 }
    : { images: [image], nextOffset: null }
  const details = await call({ action: 'get', imageId: image.id })
  assert.equal(details.width, 1920)
  assert.equal(details.mode, 'edit')
  assert.doesNotMatch(JSON.stringify([list, folders, details]), /private|prompt|dataUrl|sourceImage|fileName/i)
  client.studioLibraryQuery = async () => { throw new Error('Unable to read /private/abc.png') }
  assert.doesNotMatch((await call({ action: 'list' })).error, /private/)
})

test('each successful image or folder edit refreshes the gallery, including edits to empty folders', async () => {
  const { call, writes } = fixture()
  await call({ action: 'move', imageId: 'im-1', folder: '空' })
  await call({ action: 'move', imageId: 'im-1', folder: '' })
  await call({ action: 'set_tags', imageId: 'im-1', tags: ['新', '海报', '新'] })
  await call({ action: 'set_tags', imageId: 'im-1', tags: [] })
  await call({ action: 'create_folder', folder: '草稿' })
  await call({ action: 'rename_folder', folder: '空', newFolder: '旧' })
  await call({ action: 'remove_empty_folder', folder: '空' })
  assert.deepEqual(writes, [
    ['move', ['im-1'], '空'], 'refresh', ['move', ['im-1'], undefined], 'refresh',
    ['tags', 'im-1', ['新', '海报']], 'refresh', ['tags', 'im-1', []], 'refresh',
    ['create', '草稿'], 'refresh', ['rename', '空', '旧'], 'refresh', ['remove', '空'], 'refresh'
  ])
})

test('invalid and bulk edits, nonempty folder removal, collisions and cancelled operations cannot mutate images', async () => {
  const { call, writes, client, controller } = fixture()
  for (const args of [
    { action: 'delete', imageId: 'im-1' }, { action: 'list', folder: '封面', search: 'other' },
    { action: 'move', imageId: 'im-1', ids: ['im-1', 'im-2'], folder: '空' },
    { action: 'move', imageId: '../image', folder: '' }, { action: 'move', imageId: 'im-1', folder: 'missing' },
    { action: 'set_tags', imageId: 'im-1', tags: ['x', 2] }, { action: 'set_tags', imageId: 'im-1' },
    { action: 'create_folder', folder: '../tmp' }, { action: 'rename_folder', folder: '空', newFolder: '封面' },
    { action: 'remove_empty_folder', folder: '封面' }, { action: 'remove_empty_folder', folder: '*' }
  ]) assert.ok((await call(args)).error)
  client.studioLibraryListFolders = async () => { controller.abort(); return [{ name: '空', count: 0 }] }
  assert.equal((await call({ action: 'remove_empty_folder', folder: '空' })).error, 'Cancelled.')
  assert.deepEqual(writes, [])
})
