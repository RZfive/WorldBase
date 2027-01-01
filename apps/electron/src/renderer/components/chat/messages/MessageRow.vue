<script setup lang="ts">
import OnlineMessageStatus from './OnlineMessageStatus.vue'
import MessageReactions from './MessageReactions.vue'
import MessageActionTooltip from './MessageActionTooltip.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'
import { computed } from 'vue'
import SidebarIcon from '../layout/SidebarIcon.vue'
import { companionPortrait } from '../../companion/render-avatar'
import { useI18n } from 'vue-i18n'
import { buildMessageBlocks, formatTurnDuration, getContentText, hasRenderableContent, isStreamingAssistant } from '../message-utils'
import { buildRenderSegments, collapsedTurnSegments, isMediaBlock, isSubagentBlock } from '../message-segments'
import type { ChatMessage, ChatMessageBlock, FilePreviewState } from '../types'
import type { ImageSelection } from '../media/image-gallery'
import ThinkingBlock from '../blocks/ThinkingBlock.vue'
import ToolGroupBlock from '../blocks/ToolGroupBlock.vue'
import ToolRunDetails from '../blocks/ToolRunDetails.vue'
import SubagentDelegationBlock from '../blocks/SubagentDelegationBlock.vue'
import GeneratedMediaBlock from '../blocks/GeneratedMediaBlock.vue'
import LightAppCard from '../../lightapps/LightAppCard.vue'
import GroupProgressBlock from '../blocks/GroupProgressBlock.vue'
import GroupDirectReplyBlock from '../blocks/GroupDirectReplyBlock.vue'
import GroupUserInjectionBlock from '../blocks/GroupUserInjectionBlock.vue'
import GroupPeerMessageBlock from '../blocks/GroupPeerMessageBlock.vue'
import OnlineGroupAttachmentBlock from '../blocks/OnlineGroupAttachmentBlock.vue'
import OnlineGroupDelegationBlock from '../blocks/OnlineGroupDelegationBlock.vue'
import AttachmentBlock from '../blocks/AttachmentBlock.vue'
import AuthRequestBlock from '../blocks/AuthRequestBlock.vue'
import SudoPasswordBlock from '../blocks/SudoPasswordBlock.vue'
import ContentBlock from '../blocks/ContentBlock.vue'
import ErrorBlock from '../blocks/ErrorBlock.vue'
import MessageEditBox from './MessageEditBox.vue'
import HandoffSource from './HandoffSource.vue'

const props = defineProps<{
  msg: ChatMessage
  index: number
  isLoading: boolean
  latestAssistantMessageIndex: number
  pinnedExportIndex: number
  filePreview: FilePreviewState
  collapsedThinking: Record<string, boolean>
  turnExpanded?: boolean
  assistantIcon?: string
  assistantName?: string
  editingMessageId?: string | null
  readonly?: boolean
  sideChat?: boolean
  companion?: boolean
  animateEntrance?: boolean
  continuation?: boolean
  joinsNext?: boolean
}>()

const { t } = useI18n()

const emit = defineEmits<{
  (e: 'mentionAuthor', message: ChatMessage): void
  (e: 'replyMessage', message: ChatMessage): void
  (e: 'reactMessage', payload: {message: ChatMessage; emoji: string; active: boolean}): void
  (e: 'jumpReply', messageId: string): void
  (e: 'respondAuth', requestId: string, approved: boolean): void
  (e: 'respondSudoPassword', requestId: string, password: string | null): void
  (e: 'toggleThinking', blockId: string): void
  (e: 'toggleTurn'): void
  (e: 'openLightbox', messageIndex: number, blockIndex: number, partIndex: number): void
  (e: 'openAttachmentLightbox', image: string | ImageSelection): void
  (e: 'openMermaidPreview', code: string): void
  (e: 'requestEditMessage', messageId: string): void
  (e: 'forkMessage', messageId: string): void
  (e: 'submitEdit', payload: { messageId: string; text: string; mode: 'fork' | 'inplace' }): void
  (e: 'cancelEdit'): void
  (e: 'removeAnnotation', annotationId: string): void
  (e: 'openAnnotationThread', payload: { annotationId: string; anchor: { left: number; top: number; right: number; bottom: number } }): void
  (e: 'openFilePath', filePath: string): void
  (e: 'openSubagent', taskId: string, keyboard: boolean, page?: import('../../workspace/subagent-workspace').TeamTab): void
  (e: 'openSubagents', keyboard: boolean): void
}>()

function getBlocks (): ChatMessageBlock[] {
  return buildMessageBlocks(props.msg, props.index, props.filePreview, props.latestAssistantMessageIndex, props.isLoading)
}

function hasRenderableBlock (block: ChatMessageBlock): boolean {
  if (block.kind === 'content') return hasRenderableContent(block.content)
  if (block.kind === 'thinking') return block.text.trim().length > 0
  return true
}

function getMessageAuthor (): string {
  if (props.companion && props.msg.role === 'assistant' && props.assistantName) return props.assistantName
  return props.msg.role === 'assistant' ? (props.msg.speakerName || props.assistantName || 'WorldBase AI') : t('chatUi.you')
}

// Chrome avatars are SVG (design v1.7); a customized assistant emoji keeps its identity.
const customAssistantEmoji = computed(() => {
  const raw = (props.msg.speakerIcon ?? props.assistantIcon)?.trim() || ''
  return raw && raw !== '🤖' ? raw : ''
})

function getModelLabel (): string {
  return props.msg.modelLabel || 'WorldBase AI'
}

function getMessageText (): string {
  return getContentText(props.msg.content)
}

const blocks = computed(() => getBlocks())
const isStreamingAssistantMessage = computed(() => isStreamingAssistant(props.msg, props.index, props.latestAssistantMessageIndex, props.isLoading))
const streamingContentBlockIndex = computed(() => {
  const last = blocks.value.at(-1)
  if (!isStreamingAssistantMessage.value || last?.kind !== 'content') return -1
  // A pending newline after an action must not flash an output placeholder.
  if (blocks.value.length > 1 && !hasRenderableBlock(last)) return -1
  return blocks.value.length - 1
})
const messageText = computed(() => getMessageText())
const roomReplyStatus = computed(() => {
  const status = props.msg.roomReplyStatus
  return !props.isLoading && (status === 'queued' || status === 'running') ? 'stopped' : status
})
const roomReplyStatusLabel = computed(() => {
  switch (roomReplyStatus.value) {
    case 'queued': return t('mainDialog.groupProgressWaitingStart')
    case 'running': return t('chatUi.toolStageRunning')
    case 'completed': return t('chatUi.groupStatusCompleted')
    case 'failed': return t('chatUi.groupStatusFailed')
    case 'stopped': return t('chatUi.toolStageStopped')
    default: return ''
  }
})

const renderSegments = computed(() => buildRenderSegments(blocks.value, {
  roomReply: Boolean(props.msg.roomReplyStatus)
}))
const isWorkStreaming = computed(() => (props.isLoading && roomReplyStatus.value === 'running') || isStreamingAssistantMessage.value)

// Only the trailing work group belongs to the live turn; older groups in the
// same message are settled and must not keep ticking while a later group works.
const lastGroupSegmentIndex = computed(() => {
  for (let i = renderSegments.value.length - 1; i >= 0; i--) {
    const segment = renderSegments.value[i]
    if (segment.lightApp) return -1
    if (segment.type === 'group') {
      const last = segment.groupEntries.at(-1)?.blockIndex ?? segment.blockIndex
      if (blocks.value.slice(last + 1).some(block => isSubagentBlock(block) || isMediaBlock(block)) &&
          !segment.groupEntries.some(({ block }) => block.kind === 'tool' && block.toolRun.status === 'running')) return -1
      return i
    }
    if (segment.block.kind === 'content' && hasRenderableBlock(segment.block)) break
  }
  return -1
})

// A thinking block is only "live" while it is the newest block and still open —
// message-level streaming alone made every historical thinking block tick.
function isStreamingThinkingBlock (block: ChatMessageBlock, blockIndex: number): boolean {
  return isStreamingAssistantMessage.value &&
    block.kind === 'thinking' &&
    block.endedAt == null &&
    blockIndex === blocks.value.length - 1
}

const isHumanMessage = computed(()=>props.msg.role==='user' || props.msg.speakerKind==='human')
const isUserMessage = computed(() => props.msg.role === 'user')
const turnLabel = computed(() => {
  if (props.msg.role !== 'assistant' || isHumanMessage.value || props.msg.online || isWorkStreaming.value) return ''
  return formatTurnDuration(props.msg.turnDurationMs, t)
})
const collapsedSegments = computed(() => turnLabel.value ? collapsedTurnSegments(renderSegments.value) : renderSegments.value)
const hasTurnActivity = computed(() => Boolean(turnLabel.value) &&
  renderSegments.value.some((segment, index) => segment !== collapsedSegments.value[index]))
const visibleSegments = computed(() => props.turnExpanded ? renderSegments.value : collapsedSegments.value)
const inlineReplyBlockIndex = computed(() => {
  if (!props.msg.online || !isHumanMessage.value) return -1
  for (let index = blocks.value.length - 1; index >= 0; index--) {
    const block = blocks.value[index]
    if (block.kind === 'online_group_attachment' || (block.kind === 'content' && hasRenderableBlock(block))) return index
  }
  return -1
})
const inlineReply = computed(() => inlineReplyBlockIndex.value >= 0)
const lastContentBlockIndex = computed(() => {
  for (let index = blocks.value.length - 1; index >= 0; index--) {
    if (blocks.value[index].kind === 'content') return index
  }
  return -1
})
const combinedActions = computed(() => Boolean(props.msg.online) && !isHumanMessage.value
  && !isStreamingAssistantMessage.value && lastContentBlockIndex.value >= 0
  && hasRenderableBlock(blocks.value[lastContentBlockIndex.value]!))
const isMessageEditable = computed(() => isUserMessage.value && Boolean(props.msg.id) && !props.isLoading)
const isEditing = computed(() => Boolean(props.msg.id) && props.editingMessageId === props.msg.id)
const editableText = computed(() => (typeof props.msg.content === 'string' ? props.msg.content : props.msg.content.map(part => part.type === 'text' ? (part.text || '') : '').join('\n\n')))
const hasImages = computed(() => Array.isArray(props.msg.content) && props.msg.content.some(part => part.type === 'image_url'))
</script>

<template>
  <article class="message-row" :class="[props.msg.role, { 'remote-human': isHumanMessage && !isUserMessage, 'joins-next': props.joinsNext }]">
    <div class="message-column" :class="props.msg.role">
      <div v-if="props.msg.role === 'assistant' && !props.continuation" class="message-meta">
        <img v-if="companion" :src="companionPortrait" alt="" width="32" height="32" />
        <span v-else class="message-agent-avatar" aria-hidden="true">
          <span v-if="customAssistantEmoji" class="message-agent-emoji"><UiIconText :text="customAssistantEmoji" /></span>
          <SidebarIcon v-else name="robot" :size="18" />
        </span>
        <UiButton v-if="props.msg.online" type="button" variant="ghost" size="inline"
          class="message-author message-author-mention" :aria-label="`@${getMessageAuthor()}`"
          @mousedown.prevent @click="emit('mentionAuthor', props.msg)">
          <span class="message-author-prefix" aria-hidden="true">@</span><span class="message-author-name">{{ getMessageAuthor() }}</span>
        </UiButton>
        <span v-else class="message-author">{{ getMessageAuthor() }}</span>
        <span v-if="roomReplyStatusLabel" class="message-agent-status" :class="roomReplyStatus" role="status">
          {{ roomReplyStatusLabel }}
        </span>
        <span v-else-if="isHumanMessage" class="message-human-icon" role="img" :aria-label="getModelLabel()" :title="getModelLabel()">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="8" r="3.5" />
            <path d="M5.5 20v-1.5a6.5 6.5 0 0 1 13 0V20" />
          </svg>
        </span>
        <span v-else-if="props.msg.speakerKind === 'agent' || props.msg.blocks?.some(block => block.kind === 'online_group_delegation')" class="message-model-chip">
          <span class="message-human-icon" role="img" aria-label="Agent" title="Agent"><SidebarIcon name="robot" :size="16" /></span>
          <span v-if="getModelLabel().replace(/^Agent(?:\s*[·•]\s*)?/, '').trim()">{{ getModelLabel().replace(/^Agent(?:\s*[·•]\s*)?/, '').trim() }}</span>
        </span>
        <span v-else class="message-model-chip">{{ getModelLabel() }}</span>
      </div>

      <template v-if="isEditing">
        <MessageEditBox
          :initial-text="editableText"
          :in-place-only="sideChat || companion"
          :has-images="hasImages"
          :busy="props.isLoading"
          @submit="(text, mode) => emit('submitEdit', { messageId: props.msg.id || '', text, mode })"
          @cancel="emit('cancelEdit')"
        />
      </template>

      <template v-else>
        <UiButton v-if="hasTurnActivity" type="button" variant="ghost" size="inline"
          class="turn-duration" :aria-expanded="turnExpanded" @click="emit('toggleTurn')">
          {{ turnLabel }}<UiIcon name="chevron-right" class="turn-chevron size-4" />
        </UiButton>
        <span v-else-if="turnLabel" class="turn-duration">{{ turnLabel }}</span>
        <HandoffSource v-if="isUserMessage && msg.handoff?.sourceId" :source-id="msg.handoff.sourceId" />
        <div class="message-flow" :class="[props.msg.role, { 'with-reply': Boolean(msg.online?.reply), 'reply-continuation': props.continuation }]">
          <UiButton v-if="msg.online?.reply" variant="ghost" size="row" class="online-reply-preview" :class="{'with-image': Boolean(msg.online.reply.image)}" @click="emit('jumpReply',msg.online.reply.messageId)">
            <svg class="online-reply-quote" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path transform="rotate(180 12 12)" d="M5 5a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h2c0 2-1 3-3 4v2c4-1 6-4 6-8V7a2 2 0 0 0-2-2H5Zm11 0a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h2c0 2-1 3-3 4v2c4-1 6-4 6-8V7a2 2 0 0 0-2-2h-3Z" /></svg>
            <strong>{{ msg.online.reply.author }}</strong><span>{{ msg.online.reply.text }}</span>
            <OnlineGroupAttachmentBlock v-if="msg.online.reply.image" class="online-reply-thumbnail" thumbnail :block="{id: `reply-image:${msg.online.reply.messageId}`, kind:'online_group_attachment', groupId:msg.online.groupId, attachment:msg.online.reply.image}" />
          </UiButton>
          <template v-for="(segment, segmentIndex) in visibleSegments" :key="segment.key">
            <!-- Consecutive activity shares one disclosure; real output stays in place. -->
            <ToolGroupBlock
              v-if="segment.type === 'group'"
              :entries="segment.groupEntries"
              :message-streaming="isWorkStreaming && segmentIndex === lastGroupSegmentIndex"
              :room-status="roomReplyStatus"
              @open-image-group="emit('openAttachmentLightbox', $event)"
              @open-file-path="filePath => emit('openFilePath', filePath)"
            />

            <!-- Single (ungrouped) blocks only: a group renders its own members,
                 so this chain can never duplicate a block that lives inside one. -->
            <template v-else>
              <LightAppCard v-if="segment.lightApp" :app="segment.lightApp">
                <template v-if="segment.block.kind === 'tool'" #trace>
                  <ToolRunDetails :run="segment.block.toolRun" />
                </template>
              </LightAppCard>

              <SubagentDelegationBlock
                v-else-if="segment.block.kind === 'tool' && segment.block.toolRun.name === 'spawn_subagents'"
                :run="segment.block.toolRun"
                @open-subagent="(taskId, keyboard, page) => emit('openSubagent', taskId, keyboard, page)"
                @open-subagents="keyboard => emit('openSubagents', keyboard)"
              />

              <GeneratedMediaBlock
                v-else-if="segment.block.kind === 'tool' && isMediaBlock(segment.block)"
                :run="segment.block.toolRun"
                :streaming="isWorkStreaming"
                @open-image="emit('openAttachmentLightbox', $event)"
              />

              <ThinkingBlock
                v-else-if="segment.block.kind === 'thinking' && hasRenderableBlock(segment.block)"
                :block="segment.block"
                :is-streaming="isStreamingThinkingBlock(segment.block, segment.blockIndex)"
                :is-collapsed="props.collapsedThinking[segment.block.id] !== false"
                @toggle="emit('toggleThinking', segment.block.id)"
              />

              <GroupProgressBlock
                v-else-if="segment.block.kind === 'group_progress'"
                :block="segment.block"
              />

              <GroupDirectReplyBlock
                v-else-if="segment.block.kind === 'group_direct_reply'"
                :block="segment.block"
              />

              <GroupUserInjectionBlock
                v-else-if="segment.block.kind === 'group_user_injection'"
                :block="segment.block"
              />

              <GroupPeerMessageBlock
                v-else-if="segment.block.kind === 'group_peer_message'"
                :block="segment.block"
              />

              <div v-else-if="segment.block.kind === 'online_group_attachment'"
                class="message-content-line attachment-content-line"
                :class="{ 'with-inline-reply': inlineReply && segment.blockIndex === inlineReplyBlockIndex }">
                <OnlineGroupAttachmentBlock :block="segment.block" :outgoing="isUserMessage" @open-image-preview="emit('openAttachmentLightbox', $event)">
                <template #actions>
                <div v-if="inlineReply && segment.blockIndex === inlineReplyBlockIndex" class="inline-message-controls">
                  <div class="online-message-actions">
                    <MessageActionTooltip :label="$t('onlineGroups.reply')">
                      <UiButton variant="ghost" size="icon-xs" type="button" @click="emit('replyMessage', msg)"><UiIcon name="undo" /></UiButton>
                    </MessageActionTooltip>
                    <MessageReactions v-if="msg.online" :message="msg.online" trigger-only @react="payload => emit('reactMessage', {message: msg, ...payload})" />
                  </div>
                  <OnlineMessageStatus v-if="isUserMessage && msg.online" :message="msg.online" />
                </div>
                </template>
                </OnlineGroupAttachmentBlock>
              </div>

              <OnlineGroupDelegationBlock
                v-else-if="segment.block.kind === 'online_group_delegation'"
                :block="segment.block"
              />

              <AttachmentBlock
                v-else-if="segment.block.kind === 'attachment'"
                :block="segment.block"
              />

              <AuthRequestBlock
                v-else-if="segment.block.kind === 'auth_request'"
                :block="segment.block"
                @respond-auth="(requestId, approved) => emit('respondAuth', requestId, approved)"
              />

              <SudoPasswordBlock
                v-else-if="segment.block.kind === 'sudo_password_request'"
                :block="segment.block"
                @respond-sudo-password="(requestId, password) => emit('respondSudoPassword', requestId, password)"
              />

              <ErrorBlock
                v-else-if="segment.block.kind === 'error'"
                :block="segment.block"
              />

              <div
                v-else-if="segment.block.kind === 'content' && (hasRenderableBlock(segment.block) || segment.blockIndex === streamingContentBlockIndex)"
                class="message-content-line"
                :class="{ 'with-inline-reply': inlineReply && segment.blockIndex === inlineReplyBlockIndex }"
              >
                <ContentBlock
                  :block="segment.block"
                  :role="isHumanMessage ? 'user' : props.msg.role"
                  :bubble-outgoing="isUserMessage"
                  :handoff="isUserMessage && Boolean(msg.handoff?.sourceId)"
                  :animate-entrance="isHumanMessage && props.animateEntrance"
                  :bubble-key="`${props.msg.id || props.index}:${segment.blockIndex}`"
                  :message-index="props.index"
                  :block-index="segment.blockIndex"
                  :is-streaming-block="segment.blockIndex === streamingContentBlockIndex"
                  :pin-export-bar="segment.blockIndex === props.pinnedExportIndex"
                  :message-text="isHumanMessage ? messageText : ''"
                  :annotations="props.msg.annotations"
                  @open-lightbox="(mi, bi, pi) => emit('openLightbox', mi, bi, pi)"
                  @open-image-group="emit('openAttachmentLightbox', $event)"
                  @open-mermaid-preview="(code) => emit('openMermaidPreview', code)"
                  @remove-annotation="(annotationId) => emit('removeAnnotation', annotationId)"
                  @open-annotation-thread="(payload) => emit('openAnnotationThread', payload)"
                >
                  <template v-if="combinedActions && segment.blockIndex === lastContentBlockIndex" #actions>
                    <MessageActionTooltip :label="$t('onlineGroups.reply')">
                      <UiButton variant="ghost" size="icon-xs" type="button" @click="emit('replyMessage', msg)"><UiIcon name="undo" /></UiButton>
                    </MessageActionTooltip>
                    <MessageReactions v-if="msg.online" :message="msg.online" trigger-only @react="payload => emit('reactMessage', {message: msg, ...payload})" />
                  </template>
                </ContentBlock>
                <div v-if="inlineReply && segment.blockIndex === inlineReplyBlockIndex" class="inline-message-controls">
                  <div class="online-message-actions">
                    <MessageActionTooltip :label="$t('onlineGroups.reply')">
                      <UiButton variant="ghost" size="icon-xs" type="button" @click="emit('replyMessage', msg)"><UiIcon name="undo" /></UiButton>
                    </MessageActionTooltip>
                    <MessageReactions v-if="msg.online" :message="msg.online" trigger-only @react="payload => emit('reactMessage', {message: msg, ...payload})" />
                  </div>
                  <OnlineMessageStatus v-if="isUserMessage && msg.online" :message="msg.online" />
                </div>
              </div>
            </template>
          </template>

          <MessageReactions v-if="msg.online" :message="msg.online" :outgoing="isUserMessage" @react="payload => emit('reactMessage', {message: msg, ...payload})" />
          <div v-if="msg.online && !inlineReply && !combinedActions" class="online-message-footer">
            <OnlineMessageStatus v-if="isUserMessage" :message="msg.online" />
            <div class="online-message-actions">
              <MessageActionTooltip :label="$t('onlineGroups.reply')">
                <UiButton variant="ghost" size="icon-xs" type="button" @click="emit('replyMessage', msg)"><UiIcon name="undo" /></UiButton>
              </MessageActionTooltip>
              <MessageReactions :message="msg.online" trigger-only @react="payload => emit('reactMessage', {message: msg, ...payload})" />
            </div>
          </div>
          <div v-if="!props.readonly && !props.msg.online && isUserMessage && props.msg.id" class="message-user-actions">
            <UiButton variant="ghost" size="sm"
              v-if="isMessageEditable"
              class="message-user-action-btn"
              type="button"
              :title="$t('chatUi.editMessageAction')"
              @click="emit('requestEditMessage', props.msg.id)"
            >
              {{ $t('chatUi.editMessageAction') }}
            </UiButton>
            <UiButton v-if="!sideChat && !companion" variant="ghost" size="sm"
              class="message-user-action-btn"
              type="button"
              :disabled="props.isLoading"
              :title="$t('chatUi.forkFromHereAction')"
              @click="emit('forkMessage', props.msg.id)"
            >
              {{ $t('chatUi.forkFromHereAction') }}
            </UiButton>
          </div>
        </div>
      </template>
    </div>
  </article>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.online-reply-preview { display:flex; flex-direction:column; align-items:flex-start; gap:3px; position:relative;border:0; max-width:100%; padding:10px 12px 10px 34px; background:var(--ui-field); }
.online-reply-quote {position:absolute;top:11px;left:11px;color:var(--ui-muted);opacity:.65;}
.online-reply-preview.with-image { padding-right:68px; min-height:64px; }
.online-reply-thumbnail { position:absolute; right:10px; top:50%; transform:translateY(-50%); }
.attachment-content-line .inline-message-controls { flex:0 0 auto; }
.online-reply-preview span { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; text-align:left; font-size:12px; color:var(--ui-muted); }
.online-message-footer {display:flex;align-items:center;gap:8px;margin-top:-8px;min-height:28px;}
.message-content-line { display: contents; }
.message-content-line.with-inline-reply { display: flex; align-items: center; gap: 6px; min-width: 0; }
.attachment-content-line.with-inline-reply { align-items: flex-end; }
.with-inline-reply > :deep(.online-attachment-block),
.with-inline-reply > :deep(.message-bubble) { flex: 0 1 auto; min-width: 0; margin-left: 0; }
.inline-message-controls { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
.message-flow.user .with-inline-reply { justify-content: flex-end; }
.message-flow.user .inline-message-controls { order: -1; }
.inline-message-controls > .online-message-actions { flex: 0 0 auto; }
.online-message-actions {display:flex;gap:2px;opacity:0;transition:opacity 180ms ease;}
.message-row:hover .online-message-actions,.online-message-actions:focus-within {opacity:1;}
.message-row {
  box-sizing: border-box;
  width: min(100%, var(--chat-message-track-max, 1180px));
  margin: 0 auto;
  padding: 0 0 20px;
}

.message-row.joins-next { padding-bottom: 0; }

.message-row.remote-human .message-column {width:min(78%,var(--chat-user-message-max,820px));margin-left:0;}

.message-row.user {
  display: flex;
  justify-content: flex-end;
}

.message-column {
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.message-column.user {
  width: min(78%, var(--chat-user-message-max, 820px));
  margin-left: auto;
}

.turn-duration {
  @apply inline-flex items-center self-start gap-1 text-ui-section font-medium;
  color: light-dark(#898a8c, #aaabad);
  min-height: 24px;
  font-variant-numeric: tabular-nums;
}
button.turn-duration:hover,
button.turn-duration:focus-visible {
  @apply bg-transparent text-(--app-text-strong);
}
.turn-chevron { transition: transform 140ms ease; }
.turn-duration[aria-expanded="true"] .turn-chevron { transform: rotate(90deg); }
@media (prefers-contrast: more) {
  .turn-duration { color: var(--app-text-strong); }
}
@media (prefers-reduced-motion: reduce) {
  .turn-chevron { transition: none; }
}

.message-flow {
  width: 100%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 15px;
  overflow-wrap: anywhere;
  /* Base typography for chat content blocks. Block components use em so their
     text and row heights scale with the user preference. The message meta
     (author/model label) above is intentionally stable chrome. */
  font-family: var(--chat-font-family);
  font-size: var(--chat-font-size);
}

.message-flow.user {
  align-items: flex-end;
}

.message-column:has(> .message-meta) > .message-flow.with-reply {
  margin-top: 0;
}
.message-flow.with-reply.reply-continuation {
  margin-top: 2px;
}
.message-flow.with-reply > .online-reply-preview {
  margin-bottom: -11px;
}

.message-flow > :deep(.message-reactions) {
  margin-top: -11px;
  margin-bottom: 2px;
}

.message-user-actions {
  display: flex;
  gap: 6px;
  opacity: 0;
  transition: opacity var(--duration-fast) ease;
}

.message-row:hover .message-user-actions,
.message-user-actions:focus-within {
  opacity: 1;
}

/* No hover available (touch) - keep the actions visible. */
@media (hover: none) {
  .message-user-actions {
    opacity: 0.75;
  }
}

.message-user-action-btn {
  @apply cursor-pointer;
  transition: border-color var(--duration-fast) ease, color var(--duration-fast) ease;
}

.message-user-action-btn:hover:not(:disabled) {
  @apply text-(--app-text-strong);
}

.message-user-action-btn:disabled {
  opacity: 0.4;
  @apply cursor-not-allowed;
}

.message-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 24px;
  @apply text-muted-foreground;
}

.message-author-mention {
  display: inline-flex;
  align-items: baseline;
  margin-left: -6px;
  padding: 0;
  border: 0;
  background: transparent;
  font-family: inherit;
  cursor: pointer;
}
.message-author-prefix { width: 1em; visibility: hidden; }
.message-author-mention:hover,
.message-author-mention:focus-visible { color: var(--app-accent-strong); }
.message-author-mention:hover .message-author-name,
.message-author-mention:focus-visible .message-author-name { text-decoration: underline; text-underline-offset: 3px; }
.message-author-mention:hover .message-author-prefix,
.message-author-mention:focus-visible .message-author-prefix { visibility: visible; }
.message-author {
  @apply text-ui-caption font-bold text-(--app-text-strong);
}

/* Plain faint text, not a pill chip — the model label shouldn't compete
   with the author name next to it. */
.message-human-icon { display:inline-flex; align-items:center; color:var(--ui-muted); }

.message-model-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  align-items: center;
  @apply text-(--app-text-faint) text-ui-caption;
}

.message-agent-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  @apply text-muted-foreground text-ui-caption;
}

.message-agent-status::before {
  content: '';
  width: 5px;
  height: 5px;
  @apply rounded-[50%]; corner-shape: round;
  background: currentColor;
}

.message-agent-status.running { @apply text-(--app-accent-strong); }
.message-agent-status.completed { @apply text-(--app-success); }
.message-agent-status.failed { @apply text-(--app-danger-strong); }

.message-agent-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  @apply rounded-sm;
  border: none;
  @apply [background:var(--app-accent-soft)] text-(--app-accent-strong);
  line-height: 1;
}

.message-agent-emoji {
  @apply text-[length:1rem];
}
.message-agent-emoji :deep(svg) { width: 20px; height: 20px; }

@media (max-width: 860px) {
  .message-row {
    width: 100%;
    padding-bottom: 22px;
  }

  .message-column.user {
    width: min(100%, var(--chat-user-message-max, 820px));
  }
}
</style>
