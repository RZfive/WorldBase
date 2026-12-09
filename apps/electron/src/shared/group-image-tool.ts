export const GROUP_IMAGE_TOOL_NAME = 'generate_group_image'

export const GROUP_IMAGE_TOOL_CLI_INSTRUCTIONS = [
  '## Synchronous group image tool',
  `You can call ${GROUP_IMAGE_TOOL_NAME} when the user asks for a generated image. The provider and image model are chosen automatically and are independent of your chat model.`,
  'To invoke it, return exactly one JSON object with this shape and no Markdown fences:',
  '{"worldbaseTool":"generate_group_image","arguments":{"prompt":"A detailed image prompt","aspect_ratio":"1:1","resolution":"1K","quality":"high","n":1}}',
  'Allowed aspect ratios: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4. Allowed resolutions: 1K, 2K, 4K. Allowed qualities: auto, low, medium, high. n is 1 to 4.',
  'The host executes this call synchronously and sends the resulting image to the group. Do not claim the image is generated before the host returns its result.'
].join('\n')

export interface GroupImageToolArguments {
  [key: string]: unknown
  prompt: string
  aspect_ratio?: string
  resolution?: string
  quality?: string
  n?: number
}

export function parseGroupImageToolCall (text: string): GroupImageToolArguments | null {
  const source = text.trim().replace(/^```(?:json)?\s+([\s\S]*?)\s*```$/i, '$1')
  try {
    const value = JSON.parse(source) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const result = value as Record<string, unknown>
    if (result.worldbaseTool !== GROUP_IMAGE_TOOL_NAME) return null
    const args = result.arguments
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null
    const prompt = (args as Record<string, unknown>).prompt
    if (typeof prompt !== 'string' || !prompt.trim()) return null
    return { ...(args as Record<string, unknown>), prompt: prompt.trim() } as GroupImageToolArguments
  } catch {
    return null
  }
}
