import type { ChatMessageBlock } from './types'

/**
 * Fold execution traces without moving assistant output or file cards.
 * Live and stored conversations use the same grouping and block indexes.
 */

export interface BuildRenderSegmentsOptions {
  roomReply?: boolean
}

const WORK_KINDS = ['thinking', 'tool', 'web_search', 'web_fetch'] as const
const GROUPABLE_KINDS: ReadonlySet<ChatMessageBlock['kind']> = new Set(WORK_KINDS)

export type WorkBurstBlock = Extract<ChatMessageBlock, { kind: typeof WORK_KINDS[number] }>

export interface WorkBurstEntry {
  block: WorkBurstBlock
  blockIndex: number
}

export interface MessageRenderSegment {
  type: 'single' | 'group'
  key: string
  block: ChatMessageBlock
  blockIndex: number
  groupEntries: WorkBurstEntry[]
}

function isWorkBurstBlock (block: ChatMessageBlock): block is WorkBurstBlock {
  return GROUPABLE_KINDS.has(block.kind)
}

function singleSegment (block: ChatMessageBlock, blockIndex: number): MessageRenderSegment {
  return { type: 'single', key: block.id, block, blockIndex, groupEntries: [] }
}

function buildRoomReplySegments (blocks: ChatMessageBlock[]): MessageRenderSegment[] {
  const segments: MessageRenderSegment[] = []
  let entries: WorkBurstEntry[] = []
  blocks.forEach((block, blockIndex) => {
    if (isWorkBurstBlock(block)) {
      if (!entries.length) {
        segments.push({ type: 'group', key: `group-${block.id}`, block, blockIndex, groupEntries: entries })
      }
      entries.push({ block, blockIndex })
    } else {
      if (block.kind === 'content' || block.kind === 'file_preview') entries = []
      segments.push(singleSegment(block, blockIndex))
    }
  })
  return segments
}

export function buildRenderSegments (
  blocks: ChatMessageBlock[],
  options: BuildRenderSegmentsOptions = {}
): MessageRenderSegment[] {
  if (options.roomReply) return buildRoomReplySegments(blocks)

  const segments: MessageRenderSegment[] = []
  let run: WorkBurstEntry[] = []

  const flushRun = () => {
    if (run.length === 0) return
    const renderable = run.filter(({ block }) => block.kind !== 'thinking' || block.text.trim())
    if (renderable.some(({ block }) => block.kind !== 'thinking')) {
      const { block, blockIndex } = run[0]
      segments.push({
        type: 'group',
        key: `group-${block.id}`,
        block,
        blockIndex,
        groupEntries: renderable
      })
    } else {
      for (const { block, blockIndex } of renderable) {
        segments.push(singleSegment(block, blockIndex))
      }
    }
    run = []
  }

  blocks.forEach((block, blockIndex) => {
    if (isWorkBurstBlock(block)) {
      run.push({ block, blockIndex })
      return
    }
    flushRun()
    segments.push(singleSegment(block, blockIndex))
  })
  flushRun()
  return segments
}
