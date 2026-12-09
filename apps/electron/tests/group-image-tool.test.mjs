import assert from 'node:assert/strict'
import test from 'node:test'
import { GROUP_IMAGE_TOOL_DEFINITION, generateGroupImages } from '../electron/main-process/group-image.ts'
import { GROUP_IMAGE_TOOL_CLI_INSTRUCTIONS, parseGroupImageToolCall } from '../src/shared/group-image-tool.ts'

test('the group image tool is independent of the Agent chat model', () => {
  const properties = GROUP_IMAGE_TOOL_DEFINITION.definition.parameters.properties
  assert.equal(properties.provider_id, undefined)
  assert.equal(properties.model, undefined)
  assert.equal(GROUP_IMAGE_TOOL_DEFINITION.permission, 'allow')
})

test('CLI Agents have an explicit bridge contract for synchronous group image generation', () => {
  assert.match(GROUP_IMAGE_TOOL_CLI_INSTRUCTIONS, /independent of your chat model/)
  assert.deepEqual(parseGroupImageToolCall('```json\n{"worldbaseTool":"generate_group_image","arguments":{"prompt":"A paper lantern","n":2}}\n```'), {
    prompt: 'A paper lantern',
    n: 2
  })
  assert.equal(parseGroupImageToolCall('{"worldbaseTool":"other","arguments":{"prompt":"x"}}'), null)
})

test('group generation waits for the native Studio result and reads generated library images', async () => {
  const calls = []
  const client = {
    async studioGenerate (params) {
      calls.push(['generate', params])
      return { streamId: 'studio-1', entries: [{ id: 'image-1', file: 'image-1.png', prompt: params.prompt }] }
    },
    async studioLibraryRead (id, variant) {
      calls.push(['read', id, variant])
      return { dataUrl: 'data:image/png;base64,YWJj' }
    }
  }

  const images = await generateGroupImages(client, { prompt: 'A quiet mountain lake' })

  assert.deepEqual(calls, [
    ['generate', { prompt: 'A quiet mountain lake', mode: 'generate', aspect: '1:1', resolution: '1K', quality: 'high', n: 1 }],
    ['read', 'image-1', 'full']
  ])
  assert.deepEqual(images[0], {
    id: 'image-1',
    name: 'image-1.png',
    mimeType: 'image/png',
    dataBase64: 'YWJj',
    dataUrl: 'data:image/png;base64,YWJj',
    fullUrl: 'studio-img://i/image-1/full',
    prompt: 'A quiet mountain lake',
    providerId: undefined,
    model: undefined
  })
})

test('group generation forwards mock SVG images as group-ready attachments', async () => {
  const client = {
    async studioGenerate () {
      return { entries: [{ id: 'mock-svg', file: 'mock-svg.svg', prompt: 'A simple icon' }] }
    },
    async studioLibraryRead () {
      return { dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }
    }
  }

  const [image] = await generateGroupImages(client, { prompt: 'A simple icon' })
  assert.equal(image.mimeType, 'image/svg+xml')
  assert.equal(image.dataUrl, 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')
})
