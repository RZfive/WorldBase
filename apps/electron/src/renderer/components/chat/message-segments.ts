import type { ChatMessageBlock } from './types'
import { generatedMediaKind } from '../../../shared/generated-media'
import { getContentText, hasRenderableContent } from './message-utils'
import { lightAppResult, type LightAppLink } from '../lightapps/links'

export function isSubagentBlock (block: ChatMessageBlock): boolean {
  return block.kind === 'tool' && block.toolRun.name === 'spawn_subagents'
}

export function isMediaBlock (block: ChatMessageBlock): boolean {
  return block.kind === 'tool' && Boolean(generatedMediaKind(block.toolRun.name)) &&
    (block.toolRun.status === 'running' || Boolean(block.toolRun.media?.length))
}

export interface BuildRenderSegmentsOptions {
  roomReply?: boolean
}

export type WorkBurstBlock = Extract<ChatMessageBlock, {
  kind: 'thinking' | 'tool' | 'web_search' | 'web_fetch' | 'file_preview'
}>

export interface WorkBurstEntry {
  block: WorkBurstBlock
  blockIndex: number
}

export interface MessageRenderSegment {
  lightApp?: LightAppLink
  type: 'single' | 'group'
  key: string
  block: ChatMessageBlock
  blockIndex: number
  groupEntries: WorkBurstEntry[]
}

function singleSegment (block: ChatMessageBlock, blockIndex: number): MessageRenderSegment {
  return { type: 'single', key: block.id, block, blockIndex, groupEntries: [] }
}

/**
 * A settled turn can contain several rounds of commentary and work. Keep
 * the final answer (including adjacent image parts) and standalone outputs.
 * Filter the view only so toggling never renumbers blocks or remounts the answer.
 */
export function collapsedTurnSegments (segments: MessageRenderSegment[]): MessageRenderSegment[] {
  let answerStart = -1
  for (let i = segments.length - 1; i >= 0; i--) {
    const { block } = segments[i]
    if (block.kind === 'content') {
      if (hasRenderableContent(block.content)) answerStart = i
    } else if (answerStart !== -1) break
  }
  return segments.flatMap((segment, index) => {
    const { type, block, groupEntries } = segment
    if (type === 'group') {
      // File links remain usable even when their write operations are folded.
      const results = groupEntries.filter(({ block }) => block.kind === 'file_preview' ||
        (answerStart === -1 && block.kind === 'tool' && block.toolRun.previewId))
      if (!results.length) return []
      if (results.length === groupEntries.length) return segment
      return { ...segment, ...results[0], groupEntries: results }
    }
    switch (block.kind) {
      case 'content':
        if (index >= answerStart || (Array.isArray(block.content) && block.content.some(part => part.image_url?.url))) return segment
        // A streamed report may be followed by its file and a separate closing summary.
        if (segments[index + 1]?.groupEntries.some(entry => entry.block.kind === 'file_preview') &&
            getContentText(block.content).trim().includes('\n')) return segment
        return []
      case 'thinking':
      case 'group_progress':
      case 'group_peer_message':
        return []
      case 'auth_request':
      case 'sudo_password_request':
        return block.status === 'pending' ? segment : []
      case 'tool':
        return isSubagentBlock(block) && answerStart !== -1 ? [] : segment
      default:
        return segment
    }
  })
}

/**
 * Only visible output interrupts an activity. Keep the original block indexes
 * for annotations and the first work ID for streaming, even while a thought
 * is still blank. The same pass handles live, saved and room messages.
 */
export function buildRenderSegments (
  blocks: ChatMessageBlock[],
  { roomReply = false }: BuildRenderSegmentsOptions = {}
): MessageRenderSegment[] {
  const segments: MessageRenderSegment[] = []
  let group: MessageRenderSegment | undefined

  function finishGroup () {
    if (!group) return
    if (!roomReply) {
      // A standalone thought uses the message's existing disclosure state.
      const [only] = group.groupEntries
      if (!only) segments.pop()
      else if (group.groupEntries.length === 1 && only.block.kind === 'thinking') {
        segments[segments.length - 1] = singleSegment(only.block, only.blockIndex)
      }
    }
    group = undefined
  }

  blocks.forEach((block, blockIndex) => {
    // Keep visible results outside collapsed tool activity and in turn order.
    const lightApp = block.kind === 'tool' && lightAppResult(block.toolRun)
    if (lightApp) {
      finishGroup()
      segments.push({ ...singleSegment(block, blockIndex), lightApp })
      return
    }
    if (isSubagentBlock(block) || isMediaBlock(block)) {
      finishGroup()
      segments.push(singleSegment(block, blockIndex))
      return
    }
    switch (block.kind) {
      case 'todo': // Rendered in the pinned task list, never in the message.
      case 'agent_sidechat':
      case 'group_board':
      case 'group_transcript':
        return
      case 'thinking':
      case 'tool':
      case 'web_search':
      case 'web_fetch':
      case 'file_preview':
        if (!group) {
          group = { type: 'group', key: `group-${block.id}`, block, blockIndex, groupEntries: [] }
          segments.push(group)
        }
        if (roomReply || block.kind !== 'thinking' || block.text.trim()) {
          group.groupEntries.push({ block, blockIndex })
        }
        return
      case 'content':
        // Keep a trailing draft mounted as the next streamed answer.
        if (blockIndex < blocks.length - 1 && !hasRenderableContent(block.content)) return
        break
      case 'group_peer_message':
        // A room handoff stays visible alongside the same member's activity.
        if (roomReply) {
          segments.push(singleSegment(block, blockIndex))
          return
        }
        break
      case 'error':
      case 'auth_request':
      case 'sudo_password_request':
      case 'attachment':
      case 'group_progress':
      case 'group_direct_reply':
      case 'group_user_injection':
      case 'online_group_attachment':
      case 'online_group_delegation':
        break
      default:
        // Ignore unrendered legacy records. New kinds must choose a role above.
        block satisfies never
        return
    }
    finishGroup()
    segments.push(singleSegment(block, blockIndex))
  })
  finishGroup()
  return segments
}
