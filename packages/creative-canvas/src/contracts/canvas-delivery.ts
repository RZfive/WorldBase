// Desktop chats deliver editable drafts to Studio. This API has no generation,
// arbitrary resource URL, file path, delete or project replacement capability.
export const CANVAS_DELIVERY = {
  request: 'creative-canvas:delivery:request',
  claim: 'creative-canvas:delivery:claim',
  reply: 'creative-canvas:delivery:reply',
} as const

export const draftKinds = ['note', 'image', 'video', 'audio', 'sequence'] as const
export interface CanvasDraft {
  kind: typeof draftKinds[number]
  title: string
  text?: string
  inputs?: number[]
}
export type CanvasOperation =
  | { action: 'list'; offset: number }
  | { action: 'status'; projectId: string; offset: number }
  | { action: 'open'; projectId: string }
  | { action: 'create'; title: string; nodes: CanvasDraft[] }
  | { action: 'submit'; projectId: string; revision: number; nodes: CanvasDraft[] }

export type CanvasDeliveryHandler = (
  operation: CanvasOperation, claim: () => Promise<boolean>
) => Promise<unknown>

const validId = /^[A-Za-z0-9_-]{1,256}$/
function check (valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid canvas action, project, revision, or draft nodes.')
}
function allowed (input: unknown, keys: string[]): asserts input is Record<string, unknown> {
  check(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(key => keys.includes(key)))
}
function text (value: unknown, max: number) {
  check(typeof value === 'string' && value.trim() && value.length <= max && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value))
  return value.trim()
}
function drafts (value: unknown): CanvasDraft[] {
  check(Array.isArray(value) && value.length >= 1 && value.length <= 24)
  const nodes: CanvasDraft[] = []
  for (const item of value) {
    allowed(item, ['kind', 'title', 'text', 'inputs'])
    const kind = item.kind as CanvasDraft['kind']
    check(draftKinds.includes(kind))
    const title = text(item.title, 120)
    const inputs = item.inputs ?? []
    check(Array.isArray(inputs) && inputs.length <= 24 && new Set(inputs).size === inputs.length)
    for (const index of inputs) {
      check(Number.isInteger(index) && index >= 0 && index < nodes.length)
      if (kind === 'sequence') check(nodes[index].kind === 'video')
    }
    if (kind === 'sequence') check(inputs.length && item.text === undefined)
    nodes.push({ kind, title, inputs: [...inputs],
      ...(kind !== 'sequence' && { text: text(item.text, kind === 'video' ? 2000 : 4000) }) })
  }
  return nodes
}

export function parseCanvasOperation (input: Record<string, unknown>): CanvasOperation {
  const { action, projectId, revision, offset = 0 } = input
  if (action === 'create') {
    allowed(input, ['action', 'title', 'nodes'])
    return { action, title: text(input.title, 120), nodes: input.nodes === undefined ? [] : drafts(input.nodes) }
  }
  if (action !== 'list') check(typeof projectId === 'string' && validId.test(projectId))
  if (action === 'list' || action === 'status') {
    allowed(input, action === 'status' ? ['action', 'projectId', 'offset'] : ['action', 'offset'])
    check(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0)
    return action === 'list' ? { action, offset } : { action, projectId: projectId as string, offset }
  }
  if (action === 'open') {
    allowed(input, ['action', 'projectId'])
    return { action, projectId: projectId as string }
  }
  check(action === 'submit' && typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 1)
  allowed(input, ['action', 'projectId', 'revision', 'nodes'])
  return { action, projectId: projectId as string, revision, nodes: drafts(input.nodes) }
}
