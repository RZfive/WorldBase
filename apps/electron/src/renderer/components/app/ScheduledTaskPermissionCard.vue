<script setup lang="ts">
import { ChevronDown, ShieldQuestionMark } from '@lucide/vue'
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import type { ScheduledTaskPermission } from '../../../shared/scheduled-task-permission'
import UiButton from '../ui/button/Button.vue'

const current = shallowRef<ScheduledTaskPermission | null>(null)
const collapsed = ref(false)
const submitted = ref(false)
const now = ref(Date.now())
const remaining = computed(() => Math.max(0, Math.ceil(((current.value?.expiresAt ?? 0) - now.value) / 1000)))
const clock = computed(() => Math.floor(remaining.value / 60) + ':' + String(remaining.value % 60).padStart(2, '0'))
let unsubscribe: (() => void) | undefined
let timer: ReturnType<typeof setInterval> | undefined

function update (card: ScheduledTaskPermission | null) {
  if (card?.cardId !== current.value?.cardId) {
    collapsed.value = false
    submitted.value = false
  }
  current.value = card
  now.value = Date.now()
  if (timer) clearInterval(timer)
  if (card) timer = setInterval(() => {
    now.value = Date.now()
    if (!remaining.value) update(null)
  }, 1000)
}

function respond (approved: boolean) {
  const card = current.value
  if (submitted.value || !card || Date.now() >= card.expiresAt) return
  submitted.value = true
  window.electronAPI?.respondScheduledTaskPermission(card.cardId, approved)
}

onMounted(() => {
  unsubscribe = window.electronAPI?.onScheduledTaskPermission?.(update)
})
onUnmounted(() => {
  unsubscribe?.()
  update(null)
})
</script>

<template>
  <Teleport to="body">
    <aside v-if="current && remaining" :key="current.cardId" class="schedule-approval"
      :aria-label="$t('settings.taskReport.permissionTitle')">
      <UiButton variant="ghost" size="row" type="button" class="approval-header"
        :aria-expanded="!collapsed" @click="collapsed = !collapsed">
        <ShieldQuestionMark aria-hidden="true" class="size-4 shrink-0" />
        <span aria-live="polite">{{ $t('settings.taskReport.permissionTitle') }}</span>
        <small v-if="current.pendingCount > 1">{{ $t('settings.taskReport.permissionCount', { count: current.pendingCount }) }}</small>
        <span class="ml-auto tabular-nums">{{ clock }}</span>
        <ChevronDown aria-hidden="true" class="size-4 shrink-0" :class="{ 'rotate-180': !collapsed }" />
      </UiButton>
      <template v-if="!collapsed">
        <div class="approval-body" tabindex="0">
          <strong><bdi>{{ current.taskName }}</bdi></strong>
          <pre dir="ltr">{{ current.toolName }}</pre>
          <pre v-if="current.argsSummary" class="approval-summary" dir="ltr">{{ current.argsSummary }}</pre>
        </div>
        <p>{{ $t('settings.taskReport.permissionScope') }}</p>
        <div class="approval-actions">
          <UiButton variant="outline" size="sm" type="button" :disabled="submitted" @click="respond(false)">
            {{ $t('chatUi.deny') }}
          </UiButton>
          <UiButton size="sm" type="button" :disabled="submitted" @click="respond(true)">
            {{ $t('settings.taskReport.allowOnce') }}
          </UiButton>
        </div>
      </template>
    </aside>
  </Teleport>
</template>

<style scoped>
@reference '../../../tailwind.css';

.schedule-approval {
  position: fixed;
  z-index: 2100;
  top: 52px;
  right: 16px;
  width: min(408px, calc(100vw - 32px));
  max-height: calc(100vh - 70px);
  overflow: auto;
  padding: 6px;
  border: 1px solid var(--app-border);
  border-radius: var(--ui-radius-card);
  box-shadow: 0 10px 36px rgb(0 0 0 / 20%);
  -webkit-app-region: no-drag;
  @apply text-foreground bg-background text-ui-body;
}

.approval-header {
  @apply flex w-full items-center gap-2 px-2 py-1.5 font-semibold text-(--app-accent-strong);
}

.approval-body {
  max-height: min(38vh, 320px);
  overflow: auto;
  padding: 8px;
  user-select: text;
  overflow-wrap: anywhere;
}

.approval-body pre {
  white-space: pre-wrap;
  margin: 6px 0 0;
  @apply font-mono text-ui-caption;
}

.approval-summary {
  @apply rounded-md bg-(--app-panel-muted) p-2;
}

.schedule-approval p {
  @apply mx-2 my-1 text-muted-foreground text-ui-caption;
}

.approval-actions {
  @apply flex justify-end gap-2 p-2;
}
</style>
