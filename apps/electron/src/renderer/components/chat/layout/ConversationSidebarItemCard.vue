<script setup lang="ts">
import UiButtonGroup from '../../ui/button-group/ButtonGroup.vue'
import { Trash2Icon as LucideTrash2Icon } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const Trash2Icon = superellipseIcon(LucideTrash2Icon)
import UiButton from '../../ui/button/Button.vue'
import AgentAvatar from '../../ui/icon/AgentAvatar.vue'
import UiInput from '../../ui/input/Input.vue'
import { computed, nextTick, ref, watch } from 'vue'
import SidebarIcon from './SidebarIcon.vue'
import GroupParticipantCounts from './GroupParticipantCounts.vue'
import type {
  AgentSidebarItem,
  ConversationSidebarItem,
  GroupSidebarItem,
  LongTermGoalSidebarItem
} from './ConversationSidebar.types'

type SidebarCardVariant = 'agent' | 'group' | 'conversation'

const props = withDefaults(defineProps<{
  item: AgentSidebarItem | GroupSidebarItem | ConversationSidebarItem | LongTermGoalSidebarItem
  variant: SidebarCardVariant
  draggable?: boolean
  isDragging?: boolean
  dropClass?: string | null
  nested?: boolean
  deleteTitle?: string
  showDelete?: boolean
  showPin?: boolean
  compact?: boolean
  renaming?: boolean
  renameInput?: string
}>(), {
  draggable: false,
  isDragging: false,
  dropClass: null,
  nested: false,
  deleteTitle: '',
  showDelete: false,
  showPin: false,
  compact: false,
  renaming: false,
  renameInput: ''
})

const emit = defineEmits<{
  (e: 'click'): void
  (e: 'contextmenu', event: MouseEvent): void
  (e: 'delete'): void
  (e: 'pin'): void
  (e: 'update:renameInput', value: string): void
  (e: 'commitRename'): void
  (e: 'cancelRename'): void
  (e: 'dragstart', event: DragEvent): void
  (e: 'dragover', event: DragEvent): void
  (e: 'dragleave', event: DragEvent): void
  (e: 'drop', event: DragEvent): void
  (e: 'dragend'): void
}>()

const itemIsPinned = computed(() => props.showPin && 'isPinned' in props.item && Boolean(props.item.isPinned))
const isCompactConversation = computed(() => props.compact && props.variant === 'conversation')
const groupCounts = computed(() => {
  if (props.variant !== 'group') return null
  const item = props.item as GroupSidebarItem
  return typeof item.humanCount === 'number' && typeof item.agentCount === 'number'
    ? { humans: item.humanCount, agents: item.agentCount } : null
})
const groupType = computed(() => props.variant === 'group' ? (props.item as GroupSidebarItem).groupType : undefined)
// Someone @-named this person in the group and they have not opened it since.
const groupIsMentioned = computed(() => props.variant === 'group' && (props.item as GroupSidebarItem).mentioned === true)
const showForkBadge = computed(() => props.variant === 'conversation' && (props.item as ConversationSidebarItem).isFork === true && !props.renaming)
const renameInputEl = ref<HTMLInputElement | null>(null)

function handleRenameKeydown (event: KeyboardEvent): void {
  if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Enter') emit('commitRename')
  else emit('cancelRename')
}

watch(
  () => props.renaming,
  async (renaming) => {
    if (!renaming) return
    await nextTick()
    renameInputEl.value?.focus()
    renameInputEl.value?.select()
  }
)
</script>

<template>
  <div
    :class="[
      'conv-item',
      `${variant}-item`,
      dropClass,
      {
        active: item.isActive,
        streaming: item.isStreaming,
        waitingAuth: item.pendingAuthCount > 0,
        mentioned: groupIsMentioned,
        dragging: isDragging,
        pinned: itemIsPinned,
        'conversation-item-nested': nested,
        'conversation-item-compact': isCompactConversation,
        'has-actions': showPin || showDelete,
        'has-dual-actions': showPin && showDelete
      }
    ]"
    :draggable="draggable && !renaming"
    :aria-current="item.isActive || undefined"
    @click="emit('click')"
    @contextmenu="emit('contextmenu', $event)"
    @dragstart="emit('dragstart', $event)"
    @dragover="emit('dragover', $event)"
    @dragleave="emit('dragleave', $event)"
    @drop="emit('drop', $event)"
    @dragend="emit('dragend')"
  >
    <div
      class="conv-main"
      :role="variant === 'agent' ? 'button' : undefined"
      :tabindex="variant === 'agent' ? 0 : undefined"
      :title="variant === 'agent' ? [item.title, item.subtitle].filter(Boolean).join('\n') : undefined"
      @keydown.enter.space.self.prevent="emit('click')"
    >
      <AgentAvatar v-if="variant === 'agent'" class="conv-agent-icon" :icon="item.icon" compact />
      <div class="conv-copy">
        <div :class="['conv-title-row', { 'conv-title-row-compact': isCompactConversation || variant === 'agent' }]">
          <div class="conv-title-stack">
            <UiInput as-child v-if="renaming && isCompactConversation"><input
              ref="renameInputEl"
              :value="renameInput"
              :aria-label="$t('common.rename')"
              class="conv-title-rename-input"
              type="text"
              autofocus
              @input="emit('update:renameInput', ($event.target as HTMLInputElement).value)"
              @keydown="handleRenameKeydown"
              @blur="emit('commitRename')"
              @click.stop
              @contextmenu.stop
              @mousedown.stop
              @dragstart.stop.prevent
            ></UiInput>
            <span v-else class="conv-title">{{ item.title }}</span>
            <span
              v-if="showForkBadge"
              class="conv-fork-badge"
              :title="$t('chatUi.forkedConversationBadge')"
            ><SidebarIcon name="fork" :size="11" /></span>
          </div>
          <!-- Stands on its own rather than in the chain below: being @-named
               is worth more than any other state of the group, and can come
               with one. -->
          <span
            v-if="groupIsMentioned"
            class="conv-status mention"
            :title="$t('onlineGroups.mentionedYouTitle')"
          >
            <span class="conv-status-dot"></span>{{ $t('onlineGroups.mentionedYou') }}
          </span>
          <span
            v-if="item.pendingAuthCount > 0"
            :class="['conv-status', 'auth', { compact: isCompactConversation }]"
            :title="item.pendingAuthCount > 1 ? $t('chatUi.waitingAuthCount', { count: item.pendingAuthCount }) : $t('chatUi.waitingAuth')"
          >
            <span class="conv-status-dot"></span>
            <template v-if="!isCompactConversation">
              {{ $t('chatUi.pendingAuthShort') }}<span v-if="item.pendingAuthCount > 1" class="conv-status-count">{{ item.pendingAuthCount }}</span>
            </template>
            <span v-else-if="item.pendingAuthCount > 1" class="conv-status-count">{{ item.pendingAuthCount }}</span>
          </span>
          <span
            v-else-if="item.isStreaming"
            :class="['conv-status', 'streaming', { compact: isCompactConversation }]"
            :title="$t('chatUi.generating')"
          >
            <span class="conv-status-dot"></span>
            <template v-if="!isCompactConversation">{{ $t('chatUi.runningShort') }}</template>
          </span>
          <span
            v-else-if="item.unreadCount > 0"
            :class="['conv-status', 'unread', { compact: isCompactConversation }]"
            :title="$t('chatUi.conversationCompletedReply')"
          >
            <span class="conv-status-dot"></span>
            <template v-if="!isCompactConversation">{{ $t('chatUi.conversationCompleted') }}</template>
          </span>
        </div>
        <span v-if="!isCompactConversation && variant !== 'agent'" class="conv-subtitle">
          <span v-if="groupType" class="conv-group-kind" :class="groupType">
            <span aria-hidden="true" />
            {{ $t(groupType === 'online' ? 'onlineGroups.onlineBadge' : 'onlineGroups.localBadge') }}
          </span>
          <GroupParticipantCounts v-if="groupCounts" class="conv-group-counts" :humans="groupCounts.humans" :agents="groupCounts.agents" :title="item.subtitle" />
          <span v-else class="conv-subtitle-text">{{ item.subtitle }}</span>
        </span>
      </div>
    </div>
    <UiButtonGroup v-if="!renaming && (showPin || showDelete)" size="xs" class="conv-actions" :aria-label="$t('chatUi.conversations')">
      <UiButton variant="ghost" size="icon-sm"
        v-if="showPin"
        class="conv-pin"
        :class="{ active: itemIsPinned }"
        type="button"
        :title="itemIsPinned ? $t('chatUi.unpin') : $t('chatUi.pin')"
        :aria-label="itemIsPinned ? $t('chatUi.unpin') : $t('chatUi.pin')"
        @click.stop="emit('pin')"
      >
        <SidebarIcon name="pin" :size="12" />
      </UiButton>
      <UiButton variant="ghost" size="icon-sm" v-if="showDelete" class="conv-delete" type="button" :aria-label="deleteTitle || $t('common.delete')" :title="deleteTitle || $t('common.delete')" @click.stop="emit('delete')">
        <Trash2Icon class="size-3" :stroke-width="1.8" />
      </UiButton>
    </UiButtonGroup>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.conv-item {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 30px;
  padding: 4px 8px;
  @apply rounded-[var(--ui-radius-sm)] cursor-pointer text-(--app-text-soft);
  border: none;
  background: transparent;
  transition: background 0.16s ease, color 0.16s ease;
  overflow: visible;
}

.conv-item::before,
.conv-item::after {
  content: '';
  position: absolute;
  pointer-events: none;
}

.conv-item::before {
  inset: 6px auto 6px 1px;
  width: 2px;
  @apply rounded-[var(--ui-radius-xs)];
  background: transparent;
  transition: background 0.18s ease;
}

.conv-item:hover {
  background: color-mix(in srgb, var(--app-panel-muted) 72%, transparent);
  @apply text-foreground;
}

.conv-item.active {
  background: var(--app-accent-wash);
  @apply text-(--app-text-strong);
}

.conv-item.active::before {
  @apply [background:var(--app-sig)];
  box-shadow: none;
}

.conv-item.dragging {
  opacity: 0.62;
}

.conv-item.waitingAuth {
  @apply [background:var(--app-warning-soft)];
}

.conv-item.waitingAuth.active {
  background: color-mix(in srgb, var(--app-warning-soft) 55%, var(--app-accent-wash, color-mix(in srgb, var(--app-accent) 16%, transparent)));
}

.conv-item.drop-before::after,
.conv-item.drop-after::after,
.conv-item.drop-merge::after {
  left: 0;
  right: 0;
  height: 2px;
  @apply rounded-[999px] [background:var(--app-accent-strong)]; corner-shape: round;
}

.conv-item.drop-before::after {
  top: 0;
}

.conv-item.drop-after::after {
  bottom: 0;
}

.conv-item.drop-merge::after {
  left: 10px;
  right: 10px;
  bottom: 0;
}

.conv-item.drop-merge {
  background: color-mix(in srgb, var(--app-accent-soft) 34%, transparent);
  box-shadow: none;
}

.conversation-item-nested {
  margin-left: 14px;
}

.conversation-item-compact {
  min-height: 32px;
  padding: 5px 9px 5px 10px;
}

.conversation-item-compact.conversation-item-nested {
  margin-left: 0;
}

.conv-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.conv-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.group-item { min-height:40px; padding:7px 8px; }
.group-item .conv-title { font-size:13px; line-height:20px; }
.group-item .conv-copy { flex-direction:row; align-items:center; gap:8px; }
.group-item .conv-title-row, .group-item .conv-title-stack { flex:1; min-width:0; }
.group-item .conv-subtitle { flex:0 0 auto; gap:7px; }
.conv-group-counts { gap:8px; font-size:12px; color:var(--ui-muted); }
.conv-group-counts :deep(> span) { gap:3px; }
.conv-group-counts :deep(svg) { width:14px; height:14px; }
.conv-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.conv-title-row-compact {
  min-width: 0;
  max-width: 100%;
  width: 100%;
  overflow: hidden;
}

.conv-title-stack {
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 4px;
  overflow: hidden;
}

.conv-title-row-compact .conv-title-stack {
  flex: 1;
  min-width: 0;
}

.conv-fork-badge {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  @apply text-(--app-accent-strong);
  opacity: 0.85;
}

.conv-title {
  display: block;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-body font-medium text-(--app-text-soft);
}

.conv-item.active .conv-title,
.conversation-item-compact.active .conv-title {
  font-weight: 650;
  @apply text-(--app-text-strong);
}

.conv-title-rename-input {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
}

.conv-subtitle {
  display: flex;
  align-items: center;
  gap: 5px;
  @apply text-muted-foreground text-ui-caption;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
  line-height: 1.3;
}
.conv-subtitle-text {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}
.conv-group-kind {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: 0 0 auto;
  padding: 1px 6px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-(--app-text-faint) text-ui-caption; corner-shape: round;
  line-height: 1.55;
}
.conv-group-kind > span {
  width: 4px;
  height: 4px;
  @apply rounded-[50%]; corner-shape: round;
  background: currentColor;
}
.conv-group-kind.online {
  background: color-mix(in srgb, #27a768 20%, transparent);
  color: var(--ui-online-badge-text);
  font-weight: 600;
}


.agent-item {
  min-height: 38px;
  padding: 3px 6px 3px 8px;
}

.agent-item .conv-main:focus-visible {
  outline: 2px solid var(--app-accent);
  outline-offset: 2px;
  @apply rounded-[var(--ui-radius-sm)];
}

.agent-item .conv-status {
  white-space: nowrap;
}

.conv-item.pinned .conv-title {
  @apply text-foreground;
}

.conv-item.mentioned:not(.active) .conv-title {
  @apply text-foreground;
}

/* Row actions are hover/focus-only: the active state just highlights the row
   (wash + gradient bar) and never parks buttons on it. That also keeps the
   scrim pill exactly as wide as the two visible buttons — showing it while
   only the pin is expanded used to leak a raised strip past the collapsed
   delete slot. */

/* Status as plain light text, not a pill chip — the colored dot carries the
   state, so a tinted capsule behind the label is visual noise. */
.conv-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  @apply text-ui-caption font-medium;
  letter-spacing: normal;
  flex-shrink: 0;
}

.conv-status.compact {
  gap: 0;
  min-width: 7px;
}

.conv-status.streaming {
  @apply text-(--app-accent-strong);
}

.conv-status.auth {
  @apply text-(--app-warning-strong);
}

.conv-status.unread {
  @apply text-(--app-warning-strong);
}

/* "@-named, not opened yet" (online groups): red, and heavier than the other
   states so it is picked out at a glance. It does not pulse: it waits. */
.conv-status.mention {
  @apply text-(--app-danger-strong) font-semibold;
}

.conv-status-dot {
  width: 7px;
  height: 7px;
  @apply rounded-[50%]; corner-shape: round;
  flex-shrink: 0;
  background: currentColor;
}

.conv-status.compact .conv-status-dot {
  width: 6px;
  height: 6px;
}

.conv-status.compact .conv-status-count {
  margin-left: 4px;
}

.conv-status.streaming .conv-status-dot {
  animation: pulse-dot 1.15s ease-in-out infinite;
}

.conv-status.auth .conv-status-dot {
  animation: pulse-dot 1.45s ease-in-out infinite;
}

.conv-status-count {
  @apply text-ui-caption;
  opacity: 0.86;
}

@keyframes pulse-dot {
  0%, 100% { transform: scale(0.85); opacity: 0.72; }
  50% { transform: scale(1.15); opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .conv-status-dot {
    animation: none;
  }
}

@media (max-width: 880px) {
  .conv-item {
    flex-direction: column;
    align-items: stretch;
  }

  .conv-item.conversation-item-compact,
  .conv-item.agent-item {
    flex-direction: row;
    align-items: center;
  }
}

.conv-actions { opacity:0; pointer-events:none; }
.conv-item:hover .conv-actions, .conv-item:focus-within .conv-actions { opacity:1; pointer-events:auto; }
.conversation-item-compact .conv-actions { position:absolute; right:6px; top:50%; transform:translateY(-50%); z-index:2; background:var(--ui-surface); }
.conv-item.pinned .conv-actions { opacity:1; pointer-events:auto; }
.conv-item.pinned:not(:hover):not(:focus-within) .conv-delete { display:none; }
.conv-actions[data-slot="button-group"] .conv-delete:hover:not(:disabled) { background:#ef4444; color:#fff; }
</style>
