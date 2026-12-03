<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import ConversationSidebarItemCard from './ConversationSidebarItemCard.vue'
import type {
  ConversationDragItem,
  ConversationSidebarEntry,
  ConversationSidebarItem
} from './ConversationSidebar.types'

const props = defineProps<{
  entry: Extract<ConversationSidebarEntry, { kind: 'folder' }>
  isExpanded: boolean
  isSearching: boolean
  renamingFolderId: string | null
  renameInput: string
  renamingConversationId: string | null
  conversationRenameInput: string
  folderDropClass: string | null
  folderBodyDropClass: string | null
  dragItem: ConversationDragItem | null
  conversationDropClass: (conversationId: string) => string | null
}>()

const emit = defineEmits<{
  (e: 'update:renameInput', value: string): void
  (e: 'update:conversationRenameInput', value: string): void
  (e: 'toggle'): void
  (e: 'startRename'): void
  (e: 'togglePin'): void
  (e: 'startRenameConversation', item: ConversationSidebarItem): void
  (e: 'commitRename'): void
  (e: 'commitConversationRename', id: string): void
  (e: 'cancelRename'): void
  (e: 'cancelConversationRename'): void
  (e: 'ungroup'): void
  (e: 'deleteFolder'): void
  (e: 'dragstartFolder', event: DragEvent): void
  (e: 'dragoverFolder', event: DragEvent): void
  (e: 'dragleave', event: DragEvent): void
  (e: 'dropFolder', event: DragEvent): void
  (e: 'dragend'): void
  (e: 'dragoverBody', event: DragEvent): void
  (e: 'dropBody'): void
  (e: 'selectConversation', id: string): void
  (e: 'deleteConversation', id: string): void
  (e: 'addConversation'): void
  (e: 'dragstartConversation', payload: { event: DragEvent; conversationId: string }): void
  (e: 'dragoverConversation', payload: { event: DragEvent; conversationId: string }): void
  (e: 'dropConversation', payload: { event: DragEvent; conversationId: string }): void
}>()
</script>

<template>
  <div
    :class="[
      'conv-folder',
      folderDropClass,
      folderBodyDropClass,
      { expanded: isExpanded, pinned: entry.isPinned, dragging: dragItem?.type === 'folder' && dragItem.id === entry.folder.id }
    ]"
  >
    <div
      class="conv-folder-shell"
      :draggable="!isSearching"
      @dragstart="emit('dragstartFolder', $event)"
      @dragover="emit('dragoverFolder', $event)"
      @dragleave="emit('dragleave', $event)"
      @drop="emit('dropFolder', $event)"
      @dragend="emit('dragend')"
    >
      <UiButton variant="ghost" size="row" class="conv-folder-toggle" type="button" @click="emit('toggle')">
        <div class="conv-main conv-folder-main">
          <span class="conv-avatar-shell conversation conv-folder-avatar-shell">
            <svg class="conv-icon conversation" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M2.25 5A1.5 1.5 0 0 1 3.75 3.5H6.2a1 1 0 0 1 .77.36l.57.7a1 1 0 0 0 .77.36h3.94a1.5 1.5 0 0 1 1.5 1.5v4.33a1.5 1.5 0 0 1-1.5 1.5H3.75a1.5 1.5 0 0 1-1.5-1.5z" />
            </svg>
          </span>
          <div class="conv-copy conv-folder-copy">
            <div class="conv-title-row conv-folder-title-row">
              <div class="conv-title-stack conv-folder-title-stack">
                <UiInput as-child v-if="renamingFolderId === entry.folder.id"><input

                  :value="renameInput"
                  class="conv-folder-rename-input"
                  autofocus
                  @input="emit('update:renameInput', ($event.target as HTMLInputElement).value)"
                  @keydown.enter.prevent="emit('commitRename')"
                  @keydown.escape="emit('cancelRename')"
                  @blur="emit('commitRename')"
                  @click.stop
                ></UiInput>
                <span
                  v-else
                  class="conv-title conv-folder-title"
                  :title="$t('chatUi.doubleClickRenameFolder')"
                  @dblclick.stop="emit('startRename')"
                >{{ entry.folder.name }}</span>
              </div>
            </div>
          </div>
        </div>
      </UiButton>
      <div :class="['conv-folder-actions', { 'is-pinned': entry.isPinned }]">
        <UiButton variant="ghost" size="icon-sm"
          class="conv-folder-pin-btn"
          :class="{ active: entry.isPinned }"
          type="button"
          :title="entry.isPinned ? $t('chatUi.unpin') : $t('chatUi.pinFolder')"
          :aria-label="entry.isPinned ? $t('chatUi.unpin') : $t('chatUi.pinFolder')"
          @click.stop="emit('togglePin')"
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M9.5 2.5L13.5 6.5L10.5 7.5L8.5 11.5L7 10L4.5 12.5L6 8.5L4.5 7L8.5 5L9.5 2.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
          </svg>
        </UiButton>
        <UiButton variant="ghost" size="icon-sm"
          class="conv-folder-action-btn conv-folder-add-conv-btn"
          type="button"
          :title="$t('chatUi.newConversationInFolder')"
          :aria-label="$t('chatUi.newConversationInFolder')"
          @click.stop="emit('addConversation')"
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        </UiButton>
        <UiButton variant="ghost" size="icon-sm" class="conv-folder-action-btn" type="button" :title="$t('chatUi.ungroupFolderKeepConversations')" @click.stop="emit('ungroup')">
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3 4h10M5 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1M6.5 7v4M9.5 7v4M4 4l.7 8.4a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9L12 4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </UiButton>
      </div>
      <UiButton variant="ghost" size="icon-sm" class="conv-folder-caret-btn" type="button" :title="$t('chatUi.expandCollapse')" @click.stop="emit('toggle')">
        <span class="conv-folder-caret-shell" aria-hidden="true">
          <svg class="conv-folder-caret" viewBox="0 0 16 16" fill="none">
            <path d="M4.5 6.25L8 9.75L11.5 6.25" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>
      </UiButton>
    </div>

    <div
      v-if="isExpanded"
      :class="['conv-folder-children', folderBodyDropClass]"
      @dragover.self="emit('dragoverBody', $event)"
      @dragleave.self="emit('dragleave', $event)"
      @drop.self="emit('dropBody')"
    >
      <div
        v-if="entry.visibleItems.length === 0"
        class="conv-folder-empty"
      >{{ $t('chatUi.emptyFolderDropHint') }}</div>
      <ConversationSidebarItemCard
        v-for="item in entry.visibleItems"
        :key="`${entry.folder.id}-${item.id}`"
        :item="item"
        variant="conversation"
        compact
        :draggable="!isSearching"
        :is-dragging="dragItem?.type === 'conversation' && dragItem.id === item.id"
        :drop-class="conversationDropClass(item.id)"
        :renaming="renamingConversationId === item.id"
        :rename-input="conversationRenameInput"
        nested
        show-delete
        :delete-title="$t('common.delete')"
        @click="emit('selectConversation', item.id)"
        @contextmenu.prevent="emit('startRenameConversation', item)"
        @update:rename-input="emit('update:conversationRenameInput', $event)"
        @commit-rename="emit('commitConversationRename', item.id)"
        @cancel-rename="emit('cancelConversationRename')"
        @delete="emit('deleteConversation', item.id)"
        @dragstart="emit('dragstartConversation', { event: $event, conversationId: item.id })"
        @dragover="emit('dragoverConversation', { event: $event, conversationId: item.id })"
        @dragleave="emit('dragleave', $event)"
        @drop="emit('dropConversation', { event: $event, conversationId: item.id })"
        @dragend="emit('dragend')"
      />
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.conv-folder {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
}

.conv-folder::before,
.conv-folder::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  pointer-events: none;
}

.conv-folder.dragging .conv-folder-shell {
  opacity: 0.62;
}

.conv-folder.drop-before::before,
.conv-folder.drop-after::after {
  height: 2px;
  @apply rounded-[999px] [background:var(--app-accent-strong)]; corner-shape: round;
}

.conv-folder.drop-before::before {
  top: -3px;
}

.conv-folder.drop-after::after {
  bottom: -3px;
}

.conv-folder.expanded .conv-folder-caret {
  transform: rotate(0deg);
}

.conv-folder-shell {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  min-height: 30px;
  background: transparent;
  border: 1px solid transparent;
  @apply rounded-[var(--ui-radius-sm)];
  transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}

.conv-folder-shell::after {
  content: '';
  position: absolute;
  left: 34px;
  right: 10px;
  bottom: -2px;
  height: 2px;
  @apply rounded-[999px]; corner-shape: round;
  background: transparent;
  opacity: 0;
  pointer-events: none;
  transition: background 0.18s ease, opacity 0.18s ease;
}

.conv-folder-shell:hover {
  background: color-mix(in srgb, var(--app-panel-muted) 72%, transparent);
  border-color: transparent;
  @apply text-foreground;
}

.conv-folder.drop-into-folder .conv-folder-shell {
  background: color-mix(in srgb, var(--app-accent-soft) 20%, transparent);
}

.conv-folder.drop-into-folder .conv-folder-shell::after {
  opacity: 1;
  bottom: 4px;
  @apply [background:var(--app-accent-strong)];
}

.conv-folder-toggle {
  flex: 1;
  min-width: 0;
  padding: 3px 4px 3px 8px;
  @apply cursor-pointer;
}

.conv-main {
  display: flex;
  gap: 9px;
  min-width: 0;
  flex: 1;
}

.conv-folder-main {
  align-items: center;
  gap: 7px;
}

.conv-avatar-shell {
  position: relative;
  width: 20px;
  height: 20px;
  @apply rounded-[var(--ui-radius-sm)];
  display: inline-flex;
  flex-shrink: 0;
  border: none;
  background: transparent;
}

.conv-folder-avatar-shell {
  align-items: center;
  justify-content: center;
}

.conv-icon {
  width: 100%;
  height: 100%;
  @apply rounded-[var(--ui-radius-sm)];
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  flex-shrink: 0;
  @apply text-[length:0.84rem];
}

.conv-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0;
}

.conv-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.conv-folder-title-row {
  justify-content: space-between;
  width: 100%;
}

.conv-title-stack {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 6px;
}

.conv-title {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption font-bold text-(--app-text-strong);
}

.conv-folder-title {
  max-width: 100%;
}

.conv-folder-caret-shell {
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[999px]; corner-shape: round;
  border: 1px solid color-mix(in srgb, var(--app-border) 80%, transparent);
  background: transparent;
  @apply text-muted-foreground;
  flex-shrink: 0;
}

.conv-folder-caret {
  width: 14px;
  height: 14px;
  transform: rotate(-90deg);
  transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}

/* Hover tools overlay the title tail instead of squeezing it — the folder
   name keeps the full row width up to the caret, so long names stay readable.
   Pinned rows keep their marker visible via an explicit bound class (:has()
   proved unreliable here and once rendered the scrim without the buttons). */
.conv-folder-actions {
  position: absolute;
  top: 50%;
  right: 34px;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  gap: 2px;
  z-index: 2;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.18s ease;
}

.conv-folder-actions::before {
  content: '';
  position: absolute;
  inset: -2px -1px;
  @apply rounded-[999px] [background:var(--app-chat-list-raised)]; corner-shape: round;
  opacity: 0;
  transform: scale(0.9);
  transform-origin: right center;
  pointer-events: none;
}

.conv-folder-shell:hover .conv-folder-actions,
.conv-folder-actions.is-pinned {
  opacity: 1;
  pointer-events: auto;
}

/* The wide scrim only exists under a fully hovered toolbar; an idle pinned
   marker shows just its own solid-circle icon, never an empty pill. */
.conv-folder-shell:hover .conv-folder-actions::before {
  opacity: 1;
  transform: scale(1);
}

.conv-folder-action-btn {
  /* Above the absolutely-positioned scrim: positioned boxes paint over
     in-flow content in the same stacking context. */
  position: relative;
  width: 20px;
  @apply cursor-pointer;
  display: inline-flex;
  transition: background 0.16s ease, color 0.16s ease;
}

.conv-folder-action-btn svg {
  width: 13px;
  height: 13px;
}

.conv-folder-action-btn:hover {
  @apply text-(--app-danger);
}

/* "New conversation in folder" — same slot as the folder actions but accent-tinted. */
.conv-folder-add-conv-btn:hover {
  @apply text-ui-accent;
}

/* Pin toggle: inside the overlay; stays visible (accented) while pinned. */
.conv-folder-pin-btn {
  position: relative;
  flex-shrink: 0;
  width: 20px;
  @apply cursor-pointer;
  display: inline-flex;
  transition: color 0.16s ease, background 0.16s ease;
}

.conv-folder-pin-btn svg {
  width: 13px;
  height: 13px;
}

.conv-folder-pin-btn:hover {
  @apply text-ui-accent;
}

.conv-folder-pin-btn.active {
  @apply text-ui-accent;
  /* Persistent marker without the hover scrim: solid circle so the title
     underneath never bleeds through the icon. */
}

.conv-folder-pin-btn.active svg path {
  fill: var(--app-accent);
}

.conv-folder.pinned .conv-folder-shell {
  border-color: color-mix(in srgb, var(--app-accent) 18%, var(--app-border));
}

.conv-folder-caret-btn {
  flex-shrink: 0;
  width: 28px;
  margin-right: 2px;
  @apply cursor-pointer;
  display: inline-flex;
}

.conv-folder-caret-btn:hover .conv-folder-caret-shell {
  border-color: color-mix(in srgb, var(--app-accent) 24%, var(--app-border));
  @apply text-foreground;
}

.conv-folder-rename-input {
  width: 100%;
  min-width: 0;
}

.conv-folder-children {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 2px;
  margin-left: 13px;
  padding: 2px 0 2px 8px;
  border-left: 1px solid color-mix(in srgb, var(--app-border) 78%, transparent);
  border-radius: 0;
  background: transparent;
}

.conv-folder-children::after {
  content: '';
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 6px;
  height: 2px;
  @apply rounded-[999px]; corner-shape: round;
  background: transparent;
  pointer-events: none;
  transition: background 0.18s ease, opacity 0.18s ease;
  opacity: 0;
}

.conv-folder-children.drop-append::after {
  opacity: 1;
  @apply [background:var(--app-accent-strong)];
}

.conv-folder-empty {
  padding: 6px 8px;
  @apply rounded-[var(--ui-radius-sm)];
  border: 1px dashed color-mix(in srgb, var(--app-border) 74%, transparent);
  background: color-mix(in srgb, var(--app-chat-list-raised) 78%, transparent);
  @apply text-(--app-text-faint) text-ui-caption;
}

@media (max-width: 880px) {
  .conv-folder-actions {
    opacity: 1;
    pointer-events: auto;
  }
}
</style>
