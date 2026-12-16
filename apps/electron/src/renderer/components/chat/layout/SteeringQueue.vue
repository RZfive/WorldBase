<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChevronUp, CircleAlert, Clock3, CornerUpLeft, LoaderCircle, X } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import { dismissSteering, type SteeringEntry } from '../panel/steering-queue'

const props = defineProps<{ items: SteeringEntry[] }>()
const emit = defineEmits<{ restore: [entry: SteeringEntry] }>()
const expanded = ref(false)
const first = computed(() => props.items.find(item => item.status === 'failed') ?? props.items[0])
const statusLabels = {
  submitting: 'chatUi.steerSubmitting',
  queued: 'chatUi.steerQueued',
  failed: 'chatUi.steerUndelivered'
} as const
</script>

<template>
  <section class="steering-queue" :aria-label="$t('chatUi.steerQueue')" aria-live="polite">
    <UiButton variant="ghost" size="row" type="button" class="queue-toggle"
      :aria-expanded="expanded" @click="expanded = !expanded">
      <template v-if="expanded">
        <span class="queue-preview">{{ $t('chatUi.steerQueue') }}</span>
      </template>
      <template v-else>
        <span class="queue-state" :class="first.status">
          <CircleAlert v-if="first.status === 'failed'" aria-hidden="true" />
          <LoaderCircle v-else-if="first.status === 'submitting'" class="motion-safe:animate-spin" aria-hidden="true" />
          <Clock3 v-else aria-hidden="true" />
          {{ $t(statusLabels[first.status]) }}
        </span>
        <span class="queue-preview" :title="first.content">{{ first.content }}</span>
      </template>
      <span v-if="items.length > 1" class="queue-count">{{ $t('chatUi.steerCount', { count: items.length }) }}</span>
      <ChevronUp class="queue-chevron" aria-hidden="true" />
    </UiButton>
    <div v-if="expanded" class="queue-list">
      <div v-for="entry in items" :key="entry.id" class="queue-entry">
        <span class="queue-state" :class="entry.status">{{ $t(statusLabels[entry.status]) }}</span>
        <span class="queue-content">{{ entry.content }}</span>
        <template v-if="entry.status === 'failed'">
          <UiButton variant="ghost" size="xs" class="queue-restore" type="button"
            @click="emit('restore', entry)">
            <CornerUpLeft aria-hidden="true" />{{ $t('chatUi.steerRestore') }}
          </UiButton>
          <UiButton variant="ghost" size="icon-xs" type="button" :aria-label="$t('chatUi.steerDiscard')"
            :title="$t('chatUi.steerDiscard')" @click="dismissSteering(entry)">
            <X aria-hidden="true" />
          </UiButton>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.steering-queue {
  margin: 0 1px;
  background: var(--ui-composer);
  border-radius: var(--ui-radius-card) var(--ui-radius-card) 0 0;
  border-bottom: 1px solid var(--chat-input-control-border);
  @apply text-ui-caption;
}

.queue-toggle {
  width: 100%;
  min-height: 37px;
  padding: 7px 13px;
  border-radius: inherit;
  @apply text-ui-caption;
}

.queue-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  flex-shrink: 0;
  color: var(--ui-accent-ink);
}

.queue-state.failed { color: var(--app-danger); }
.queue-preview, .queue-content { flex: 1; min-width: 0; color: var(--app-text-strong); }
.queue-preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.queue-content { overflow-wrap: anywhere; white-space: pre-wrap; user-select: text; }
.queue-count { white-space: nowrap; font-variant-numeric: tabular-nums; }
.queue-toggle[aria-expanded=true] .queue-chevron { transform: rotate(180deg); }

.queue-list {
  max-height: min(152px, 18vh);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 0 12px 6px;
}

.queue-entry {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding-block: 6px;
}

.queue-entry + .queue-entry { border-top: 1px solid var(--chat-input-control-border); }
.queue-restore { padding: 3px 5px; white-space: nowrap; color: var(--ui-accent-ink); }

@media (prefers-reduced-motion: no-preference) {
  .queue-chevron { transition: transform 160ms ease; }
  .steering-queue, .queue-list { animation: arrive 160ms ease-out; }
}

@keyframes arrive {
  from { transform: translateY(3px); opacity: 0; }
}
</style>
