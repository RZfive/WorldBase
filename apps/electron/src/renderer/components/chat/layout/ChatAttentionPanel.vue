<script setup lang="ts">
import { computed, ref, watchPostEffect } from 'vue'
import { revealNotificationTarget, sidebarNotificationFocus } from './sidebar-notification-focus'
import AskUserPanel, { type AskUserPanelRequest } from './AskUserPanel.vue'
import PinnedTodoPanel from './PinnedTodoPanel.vue'
import AuthPermissionPanel from './AuthPermissionPanel.vue'
import SudoPasswordPanel from './SudoPasswordPanel.vue'
import { createAttentionAccordion, type AttentionPanelId } from '../panel/attention-accordion'
import { requiresAuthDecision } from '../panel/authorization-state'
import type { AskUserAnswerPayload, AuthRequestPayload, SudoPasswordRequestPayload, TodoItem } from '../panel/types'

const props = defineProps<{
  authRequest?: AuthRequestPayload | null
  authCount?: number
  sudoRequest?: SudoPasswordRequestPayload | null
  sudoCount?: number
  requests: (AskUserPanelRequest & { conversationId?: string })[]
  items: TodoItem[]
  isLoading: boolean
}>()

const emit = defineEmits<{
  respondAuth: [requestId: string, approved: boolean]
  respondSudoPassword: [requestId: string, password: string | null]
  submit: [requestId: string, answers: AskUserAnswerPayload[]]
  cancel: [requestId: string]
}>()

const reviewId = computed(() => props.authRequest && !requiresAuthDecision(props.authRequest)
  ? props.authRequest.requestId : undefined)
const { expandedPanel, togglePanel } = createAttentionAccordion(() => {
  const ids: AttentionPanelId[] = []
  if (props.authRequest) ids.push('auth')
  if (props.sudoRequest) ids.push('sudo')
  if (props.requests.length) ids.push('ask')
  if (props.items.length) ids.push('todo')
  return ids
}, () => JSON.stringify([
  reviewId.value ? null : props.authRequest?.requestId, props.sudoRequest?.requestId,
  props.requests.map(request => request.requestId), Boolean(props.items.length)
]), () => reviewId.value)

const attention = ref<HTMLElement>()
watchPostEffect(cleanup => {
  const target = sidebarNotificationFocus.value
  if (target?.kind !== 'request' || !attention.value) return
  const request = target.panel === 'auth' ? props.authRequest
    : target.panel === 'sudo' ? props.sudoRequest : props.requests.find(q => q.requestId === target.id)
  if (!request || request.requestId !== target.id || request.conversationId !== target.conversationId) return
  if (target.panel === 'auth' && reviewId.value) return
  cleanup(revealNotificationTarget(target, attention.value, () => {
    if (expandedPanel.value !== target.panel) togglePanel(target.panel)
  }))
})
</script>

<template>
  <!-- The controls stay mounted when switching details so a new approval
       or a manual review handoff never discards an unfinished answer. -->
  <div v-if="authRequest || sudoRequest || requests.length || items.length" class="task-anchor">
    <div ref="attention" tabindex="-1" class="task-panel">
      <AuthPermissionPanel
        v-if="authRequest"
        :request="authRequest"
        :pending-count="authCount ?? 1"
        :expanded="expandedPanel === 'auth'"
        @toggle="togglePanel('auth')"
        @respond="(id, approved) => emit('respondAuth', id, approved)"
      />
      <SudoPasswordPanel
        v-if="sudoRequest"
        :request="sudoRequest"
        :pending-count="sudoCount ?? 1"
        :expanded="expandedPanel === 'sudo'"
        @toggle="togglePanel('sudo')"
        @respond="(id, password) => emit('respondSudoPassword', id, password)"
      />
      <AskUserPanel
        v-if="requests.length"
        :requests="requests"
        :expanded="expandedPanel === 'ask'"
        @toggle="togglePanel('ask')"
        @submit="(id, answers) => emit('submit', id, answers)"
        @cancel="id => emit('cancel', id)"
      />
      <PinnedTodoPanel
        v-if="items.length"
        :items="items"
        :is-loading="isLoading"
        :expanded="expandedPanel === 'todo'"
        @toggle="togglePanel('todo')"
      />
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

/* Chat docks measure only the control row. Embedded forms keep the full
   card in flow so their own scroll containers don't clip the details. */
.task-anchor {
  --strip-height: 40px;
  position: relative;
  width: min(100%, 560px, var(--chat-message-track-max, 980px));
  min-width: 0;
  min-height: var(--strip-height);
  margin-inline: auto;
}

.task-anchor:has(.team-request) { --strip-height: 32px; }

.task-panel {
  --separator: color-mix(in srgb, var(--ui-check-border) 16%, transparent);
  container: task / inline-size;
  position: var(--chat-task-position, relative);
  bottom: 0;
  width: 100%;
  display: grid;
  /* Unused auto tracks collapse to zero. The highest priority request
     keeps its label while all secondary controls share the same row. */
  grid-template-columns: minmax(0, 1fr) auto auto auto;
  grid-template-rows: auto var(--strip-height);
  overflow: hidden;
  pointer-events: auto;
  border-radius: var(--ui-radius-card);
  background: var(--ui-composer);
  box-shadow: inset 0 0 0 1px var(--separator), 0 3px 12px rgb(0 0 0 / 7%);
}

.task-panel:has(.team-request) {
  background: color-mix(in srgb,var(--app-warning) 12%,var(--ui-surface));
  border-radius: 13px;
  box-shadow: 0 0 0 1px color-mix(in srgb,var(--app-warning) 25%,var(--ui-surface)), 0 2px 6px rgb(30 41 59 / 4%);
}
.task-panel:has(.todo-detail) {
  overflow: visible;
}

.task-panel :deep(.task-strip) {
  grid-row: 2;
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0 13px;
  gap: 9px;
  border-radius: 0;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  @apply text-ui-caption text-muted-foreground;
}

.task-panel :deep(.task-strip:hover),
.task-panel :deep(.task-strip[aria-expanded=true]) {
  background: color-mix(in srgb, var(--ui-accent-ink) 8%, transparent);
  color: var(--ui-accent-ink);
}

.task-panel :deep(.task-strip:focus-visible) {
  outline: 2px solid var(--ui-accent-ink);
  outline-offset: -3px;
}

.task-panel :deep(.task-strip:not(.todo-strip):focus-visible) {
  border-radius: var(--ui-radius-card);
}

/* Keep the exposed ends of the control row rounded when progress floats above it. */
.task-panel:not(:has(.task-strip:not(.todo-strip)[aria-expanded=true])) :deep(section:first-child .task-strip) {
  border-start-start-radius: var(--ui-radius-card);
  border-end-start-radius: var(--ui-radius-card);
}

.task-panel:not(:has(.task-strip:not(.todo-strip)[aria-expanded=true])) :deep(section:last-child .task-strip) {
  border-start-end-radius: var(--ui-radius-card);
  border-end-end-radius: var(--ui-radius-card);
}

.task-panel :deep(.strip-title) {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
  color: var(--app-text-strong);
}

.task-panel :deep(.strip-chevron) {
  transition: transform 180ms ease;
}

.task-panel :deep([aria-expanded=true] .strip-chevron) {
  transform: rotate(180deg);
}

.task-panel :deep(section:not(:first-child) .task-strip) {
  position: relative;
  gap: 7px;
}

.task-panel :deep(section:not(:first-child) .task-strip)::before {
  content: '';
  position: absolute;
  left: 0;
  height: 18px;
  border-left: 1px solid var(--separator);
}

.task-panel :deep(section:not(:first-child) .task-strip[aria-expanded=true]) {
  box-shadow: inset 0 2px var(--ui-accent-ink);
}

.task-panel :deep(section:not(:first-child) .strip-chevron),
.task-panel :deep(section:not(:first-child) .strip-title),
.task-panel :deep(section:not(:first-child) .todo-strip-status) {
  display: none;
}

@container task (max-width: 460px) {
  .task-panel :deep(section:not(:first-child) .task-strip) { padding: 0 9px; gap: 5px; }
  .task-panel :deep(section:first-child .task-strip) { padding: 0 10px; gap: 6px; }
}

.task-panel :deep(.task-detail) {
  display: flex;
  flex-direction: column;
  max-height: var(--chat-detail-limit, none);
  min-width: 0;
}

.task-panel :deep(.task-detail:not(.todo-detail)) {
  grid-area: 1 / 1 / 2 / -1;
  border-bottom: 1px solid var(--separator);
}

/* Keep an outgoing detail out of the way when the next one opens. */
.task-panel:has(.task-strip[aria-expanded=true]) :deep(:is(.task-expand-leave-active, .todo-float-leave-active)) {
  display: none;
}

.task-panel :deep(.task-expand-leave-active) {
  pointer-events: none;
}

@media (prefers-reduced-motion: no-preference) {
  .task-panel :deep(.task-expand-enter-active),
  .task-panel :deep(.task-expand-leave-active) {
    transition: opacity 160ms ease, transform 160ms ease;
  }

  .task-panel :deep(.task-expand-enter-from),
  .task-panel :deep(.task-expand-leave-to) {
    opacity: 0;
    transform: translateY(6px);
  }

  .task-panel:has(.task-expand-enter-active):not(:has(.task-expand-leave-active)) {
    animation: reveal 160ms ease-out;
  }

  .task-panel:not(:has(.task-strip[aria-expanded=true])):has(.task-expand-leave-active) {
    animation: reveal 160ms ease-in reverse both;
  }
}

@keyframes reveal {
  from { clip-path: inset(calc(100% - var(--strip-height)) 0 0 round var(--ui-radius-card)); }
  to { clip-path: inset(0 round var(--ui-radius-card)); }
}

@media (prefers-reduced-motion: reduce) {
  .task-panel :deep(.strip-chevron) { transition: none; }
}
</style>
