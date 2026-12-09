import { buildStudioImageUrl } from '../../src/main/settings/image-library-store.js'
import { GROUP_IMAGE_TOOL_NAME } from '../../src/shared/group-image-tool.js'
import type { RustCustomToolDefinition, RustCustomToolRegistration, RustHarnessClient, RustStudioImageEntry } from './rust-harness-client.js'

const ASPECT_RATIOS = ['1:1', '3:2', '2:3', '16:9', '9:16', '4:3', '3:4'] as const
const RESOLUTIONS = ['1K', '2K', '4K'] as const
const QUALITIES = ['auto', 'low', 'medium', 'high'] as const

export interface GroupGeneratedImage {
  id: string
  name: string
  mimeType: string
  dataBase64: string
  dataUrl: string
  fullUrl: string
  prompt: string
  providerId?: string
  model?: string
}

export const GROUP_IMAGE_TOOL_DEFINITION: RustCustomToolDefinition = {
  definition: {
    name: GROUP_IMAGE_TOOL_NAME,
    description: 'Synchronously generate one or more images from a prompt and publish them in this group. The image provider and image model are selected automatically; do not pass chat-model settings.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1, description: 'What to generate.' },
        aspect_ratio: { type: 'string', enum: ASPECT_RATIOS },
        resolution: { type: 'string', enum: RESOLUTIONS },
        quality: { type: 'string', enum: QUALITIES },
        n: { type: 'integer', minimum: 1, maximum: 4 }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  domain: 'host',
  permission: 'allow'
}

function optionString (value: unknown, allowed: readonly string[], fallback: string): string {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback
}

function dataUrlParts (value: unknown): { mimeType: string; dataBase64: string } | null {
  if (typeof value !== 'string') return null
  const match = /^data:(image\/(?:png|jpeg|webp|gif|svg\+xml));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value.trim())
  return match ? { mimeType: match[1].toLowerCase(), dataBase64: match[2] } : null
}

function recordOf (value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export async function generateGroupImages (
  client: RustHarnessClient,
  input: Record<string, unknown>,
  signal?: AbortSignal
): Promise<GroupGeneratedImage[]> {
  signal?.throwIfAborted()
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  if (!prompt) throw new Error('A prompt is required to generate a group image.')
  const n = typeof input.n === 'number' && Number.isFinite(input.n)
    ? Math.max(1, Math.min(4, Math.floor(input.n)))
    : 1
  const generated = await client.studioGenerate({
    prompt,
    mode: 'generate',
    aspect: optionString(input.aspect_ratio, ASPECT_RATIOS, '1:1'),
    resolution: optionString(input.resolution, RESOLUTIONS, '1K'),
    quality: optionString(input.quality, QUALITIES, 'high'),
    n
  })
  signal?.throwIfAborted()
  if (!generated.entries.length) throw new Error('Image generation completed without images.')

  const images: GroupGeneratedImage[] = []
  for (const [index, entry] of generated.entries.entries()) {
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id) continue
    const libraryEntry = recordOf(entry) as RustStudioImageEntry
    const loaded = await client.studioLibraryRead(id, 'full')
    const image = dataUrlParts(loaded?.dataUrl)
    if (!image) throw new Error(`Generated image ${id} could not be read from the image library.`)
    images.push({
      id,
      name: typeof entry.file === 'string' && entry.file.trim() ? entry.file : `group-image-${index + 1}.png`,
      mimeType: image.mimeType,
      dataBase64: image.dataBase64,
      dataUrl: `data:${image.mimeType};base64,${image.dataBase64}`,
      fullUrl: buildStudioImageUrl(id, 'full'),
      prompt: typeof libraryEntry.prompt === 'string' ? libraryEntry.prompt : prompt,
      providerId: typeof libraryEntry.providerId === 'string' ? libraryEntry.providerId : undefined,
      model: typeof libraryEntry.model === 'string' ? libraryEntry.model : undefined
    })
  }
  if (!images.length) throw new Error('Image generation completed without readable images.')
  return images
}

export function createGroupImageTool (
  handler: RustCustomToolRegistration['handler']
): RustCustomToolRegistration {
  return { ...GROUP_IMAGE_TOOL_DEFINITION, handler }
}

export function groupImageToolCatalog (): RustCustomToolRegistration {
  return {
    ...GROUP_IMAGE_TOOL_DEFINITION,
    handler: async () => { throw new Error('The group image tool must be bound to an active group member.') }
  }
}
