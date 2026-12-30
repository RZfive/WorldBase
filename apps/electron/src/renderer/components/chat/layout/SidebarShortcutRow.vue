<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AtSign, Bot, ClipboardCheck, Globe, LoaderCircle, Pin, PinOff, Trash2, UsersRound } from '@lucide/vue'
import AgentAvatar from '../../ui/icon/AgentAvatar.vue'
import UiButton from '../../ui/button/Button.vue'
import ConversationActivityLabel from './ConversationActivityLabel.vue'
import { conversationStatus, pendingDecisionCount } from './conversation-activity'
import type { SidebarTarget } from './sidebar-views'

const props = defineProps<{ target: SidebarTarget; pinned?: boolean; compact?: boolean }>()
const emit = defineEmits<{ choose: [target: SidebarTarget]; pin: [key: string]; remove: [target: SidebarTarget] }>()
const { t } = useI18n()
const item = computed(() => props.target.item)
const botTask = computed(() => props.target.kind === 'bot' && !props.compact)
const status = computed(() => conversationStatus(item.value))
const waitingCount = computed(() => pendingDecisionCount(item.value))
const pinLabel = computed(() => t(props.pinned ? 'chatUi.sidebar.unpin' : 'chatUi.sidebar.pin'))
const removeLabel = computed(() => {
  const row = item.value
  if (props.compact) return ''
  if ('status' in row && !row.confirmingCreation) return t(row.status === 'draft' ? 'chatUi.discardBotDraft' : 'chatUi.deleteLongTermGoal')
  return 'conversationId' in row && row.conversationId ? t('chatUi.deleteAgentConversation') : ''
})
</script>

<template>
  <div class="sidebar-shortcut conv-item" :class="{ 'is-compact': compact, 'bot-task': botTask, active: item.isActive }" :data-shortcut="target.key">
    <UiButton variant="ghost" size="row" class="shortcut-open" :title="[item.title, item.subtitle].filter(Boolean).join('\n')" type="button"
      :aria-current="item.isActive || undefined" @click="emit('choose', target)">
      <AgentAvatar v-if="target.kind === 'agent' && !compact" :icon="item.icon" />
      <Bot v-else-if="botTask" class="task-icon size-5" :stroke-width="1.8" aria-hidden="true" />
      <component v-else :is="target.kind === 'online' ? Globe : target.kind === 'group' ? UsersRound : target.kind === 'agent' ? Bot : ClipboardCheck"
        :size="compact ? 16 : 19" aria-hidden="true" />
      <span class="shortcut-text">
        <strong class="conv-title">{{ item.title }}</strong>
        <template v-if="!compact">
          <ConversationActivityLabel v-if="status !== 'idle' && status !== 'streaming'" :item="item" />
          <span v-else-if="target.kind === 'agent'" class="shortcut-note">
            <LoaderCircle v-if="item.isStreaming" class="in-progress" :size="13" />
            {{ t(item.isStreaming ? 'chatUi.sidebar.working' : 'chatUi.sidebar.idle') }}
          </span>
          <span v-else class="shortcut-note">{{ item.subtitle }}</span>
        </template>
      </span>
      <AtSign v-if="'mentioned' in item && item.mentioned" :size="16" :aria-label="t('onlineGroups.mentionedYouTitle')" />
      <span v-else-if="compact && (waitingCount || item.unreadCount)" class="shortcut-count" :class="{ pending: waitingCount }">
        {{ Math.min(99, waitingCount || item.unreadCount) }}
      </span>
      <LoaderCircle v-else-if="item.isStreaming && (compact || target.kind === 'bot')" class="in-progress"
        :aria-label="t('chatUi.sidebar.working')" :size="16" />
      <ConversationActivityLabel v-else-if="compact && status !== 'idle' && status !== 'streaming'" :item="item" />
    </UiButton>
    <div class="shortcut-tools">
      <UiButton type="button" class="shortcut-pin" variant="ghost" size="icon-xs"
        :aria-label="pinLabel" :title="pinLabel" :aria-pressed="pinned" @click="emit('pin', target.key)">
        <component :is="pinned ? PinOff : Pin" :size="14" />
      </UiButton>
      <UiButton v-if="removeLabel" type="button" variant="ghost" size="icon-xs" :aria-label="removeLabel" :title="removeLabel"
        @click="emit('remove', target)"><Trash2 :size="14" /></UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.sidebar-shortcut { position:relative; display:flex; align-items:center; min-width:0; border-radius:var(--ui-radius-control); }
.sidebar-shortcut:hover, .sidebar-shortcut:focus-within { background:var(--ui-field-hover); }
.sidebar-shortcut.active { background:var(--app-accent-wash); }
.sidebar-shortcut.active:not(.bot-task)::before {
  content:''; position:absolute; width:3px; top:8px; bottom:8px; left:0;
  background:var(--app-accent); border-radius:2px;
}
.shortcut-open {
  @apply flex flex-1 min-w-0 items-center; gap:10px; background:transparent;
  text-align:left; padding:8px 7px; min-height:54px; border-radius:inherit; color:var(--ui-ink); cursor:pointer;
}
.shortcut-open:hover { background:transparent; }
.is-compact .shortcut-open { min-height:36px; padding:6px 10px; }
.shortcut-open > svg { flex-shrink:0; }
.shortcut-text { min-width:0; display:grid; flex:1; align-items:center; justify-items:start; gap:3px; }
.conv-title,.shortcut-note { max-width:100%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.conv-title { font-size:13px; line-height:19px; font-weight:580; }
.shortcut-note { font-size:12px; line-height:16px; color:var(--ui-muted); }
.in-progress { display:inline; vertical-align:text-bottom; color:var(--app-success); stroke-dasharray:2 4; margin-right:3px; }
@media (prefers-reduced-motion:no-preference) { .in-progress { animation:rotate-icon 2s linear infinite; } }
@keyframes rotate-icon { to { transform:rotate(360deg); } }
.shortcut-count { padding:0 5px; min-width:19px; border-radius:20px; text-align:center; color:var(--ui-primary-foreground,white); font-size:11px; line-height:19px; background:var(--ui-primary); }
.shortcut-count.pending { background:var(--app-warning); }
.shortcut-tools { display:flex; position:absolute; right:5px; padding:1px; border-radius:var(--ui-radius-sm); background:var(--ui-surface); opacity:0; pointer-events:none; }
.sidebar-shortcut:is(:hover,:focus-within) .shortcut-tools { opacity:1; pointer-events:auto; }

.bot-task { border-radius: var(--ui-radius-sm); }
@media (prefers-reduced-motion: no-preference) {
  .bot-task { transition: background-color 150ms ease; }
}
.bot-task:is(:hover, :focus-within) { background: color-mix(in srgb, var(--ui-muted) 7%, transparent); }
.bot-task .shortcut-open { padding-inline: 11px; }
.bot-task .task-icon { color: var(--ui-muted); }
.bot-task .shortcut-text { gap: 2px; }
.bot-task .conv-title { font-weight: 500; }
.bot-task .shortcut-text .conv-status {
  padding: 0;
  background: transparent;
  font-weight: 500;
  line-height: 16px;
}
.bot-task.active { background: color-mix(in srgb, var(--sidebar-highlight) 9%, transparent); }
.bot-task.active .task-icon { color: var(--sidebar-highlight); }
.bot-task.active .conv-title {
  color: color-mix(in srgb, var(--sidebar-highlight) 65%, var(--ui-ink));
  font-weight: 600;
}
.bot-task:is(:hover, :focus-within) .shortcut-tools {
  position: static;
  flex: none;
  margin-right: 5px;
  background: transparent;
}
</style>
