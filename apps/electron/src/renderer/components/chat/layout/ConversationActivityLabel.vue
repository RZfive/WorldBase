<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  CircleAlert, CircleCheck, CircleStop, KeyRound, LoaderCircle,
  MessageCircleQuestionMark, ShieldEllipsis, ShieldQuestionMark
} from '@lucide/vue'
import { conversationStatus, pendingDecisionCount, requestKinds, type ConversationActivity } from './conversation-activity'

const props = defineProps<{ item: ConversationActivity }>()
const { t } = useI18n()
const icons = {
  auth: ShieldQuestionMark,
  password: KeyRound,
  ask: MessageCircleQuestionMark,
  intervention: MessageCircleQuestionMark,
  reviewing: ShieldEllipsis,
  streaming: LoaderCircle,
  unread: CircleCheck,
  partial: CircleAlert,
  failed: CircleAlert,
  stopped: CircleStop
}
const status = computed(() => conversationStatus(props.item))
const label = computed(() => t(`chatUi.conversationActivity.${status.value}`))
const detail = computed(() => {
  const { pending, unreadCount } = props.item
  if (pending) {
    return requestKinds.filter(key => pending[key]).map(key =>
      [t(`chatUi.conversationActivity.${key}`), pending[key]! > 1 ? pending[key] : ''].join(' ').trim()
    ).join(' · ')
  }
  if (status.value === 'unread') return label.value
  return unreadCount ? label.value + ' · ' + t('chatUi.unreadReply') : label.value
})
const count = computed(() => {
  const { pending } = props.item
  const decisions = pendingDecisionCount(props.item)
  if (decisions < 2) return ''
  // Mixed queues show additional actions, not a false number of approvals.
  return pending && requestKinds.filter(key => key !== 'reviewing' && pending[key]).length > 1 ? `+${decisions - 1}` : decisions
})
</script>

<template>
  <span v-if="status !== 'idle'" :class="['conv-status', status]" :title="detail" :aria-label="detail" role="img">
    <component :is="icons[status]" class="size-3.5" aria-hidden="true" />
    {{ label }}
    <span v-if="count" class="conv-status-count">{{ count }}</span>
    <span v-if="item.unreadCount && status !== 'unread'" class="conv-unread-dot" />
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.conv-status {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 3px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  @apply text-ui-caption font-medium whitespace-nowrap text-ui-muted;
}
.conv-status:is(.auth, .ask, .password, .intervention) {
  padding: 1px 5px;
  color: color-mix(in srgb, var(--app-warning) 88%, var(--app-text-strong));
  background: var(--app-warning-soft);
  @apply rounded-[var(--ui-radius-xs)] font-semibold;
}
.conv-status:is(.streaming, .reviewing) { color: var(--app-accent-strong); }
.conv-status.unread { color: var(--app-success); }
.conv-status.partial { color: var(--app-warning); }
.conv-status.failed { color: var(--app-danger); }
.conv-unread-dot {
  height: 6px;
  width: 6px;
  margin-left: 1px;
  background: currentColor;
  border-radius: 50%;
}
@media (prefers-reduced-motion: no-preference) {
  .conv-status.streaming svg { animation: spin 1.6s linear infinite; }
}
@keyframes spin { to { transform: rotate(1turn); } }
</style>
