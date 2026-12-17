<script setup lang="ts">
import { Check, ChevronUp, Circle, CircleDot, Pause } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import { computed, ref, useId } from "vue";
import { useI18n } from "vue-i18n";
import type { TodoItem } from "../types";

const props = withDefaults(defineProps<{
  items: TodoItem[];
  isLoading: boolean;
  /** Controlled by the attention-zone accordion; undefined keeps the panel
      self-managed (standalone usage). */
  expanded?: boolean;
}>(), { expanded: undefined });

const emit = defineEmits<{
  (e: "toggle"): void;
}>();

const { t } = useI18n();
const detailId = useId();
const localExpanded = ref(false);
const collapsed = computed(() => !(props.expanded ?? localExpanded.value));
const completedCount = computed(
  () => props.items.filter((item) => item.status === "completed").length,
);
const inProgressItem = computed(
  () => props.items.find((item) => item.status === "in-progress") || null,
);
const currentStepItem = computed(
  () =>
    inProgressItem.value ||
    props.items.find((item) => item.status === "not-started") ||
    props.items[props.items.length - 1] ||
    null,
);
const currentStepTitle = computed(() => {
  if (currentStepItem.value) return currentStepItem.value.title;
  return t("chatUi.todoCompletedSummary", {
    completed: completedCount.value,
    total: props.items.length,
  });
});
const progressPercent = computed(() => {
  if (props.items.length === 0) return 0;
  return (completedCount.value / props.items.length) * 100;
});

const paused = computed(() => !props.isLoading && completedCount.value < props.items.length);

function getStatusLabel(status: TodoItem["status"]): string {
  if (status === "completed") return t("chatUi.todoStatusCompleted");
  if (status === "in-progress") return t("chatUi.todoStatusInProgress");
  return t("chatUi.todoStatusNotStarted");
}

function toggleCollapsed(): void {
  if (props.expanded === undefined) localExpanded.value = collapsed.value;
  emit("toggle");
}
</script>

<template>
  <section class="todo-shell" :aria-label="$t('chatUi.todoCurrentListAria')">
    <UiButton
      variant="ghost"
      size="row"
      class="task-strip todo-strip"
      type="button"
      :aria-label="[$t('chatUi.todoCurrentListAria'), currentStepTitle, completedCount + '/' + items.length].join(' ')"
      :title="currentStepTitle"
      :aria-expanded="!collapsed"
      :aria-controls="collapsed ? undefined : detailId"
      @click="toggleCollapsed"
    >
      <span class="todo-progress" :class="{ paused, complete: progressPercent === 100 }" aria-hidden="true">
        <Pause v-if="paused" class="size-4" />
        <Check v-else-if="progressPercent === 100" class="size-4" />
        <svg v-else class="size-[18px]" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5">
          <circle cx="10" cy="10" r="7.5" opacity=".24" />
          <circle v-if="inProgressItem" class="todo-live" cx="10" cy="10" r="2" fill="currentColor" stroke="none" />
          <circle class="todo-arc" cx="10" cy="10" r="7.5" pathLength="100" stroke-linecap="round"
            stroke-dasharray="100" :stroke-dashoffset="100 - progressPercent" transform="rotate(-90 10 10)" />
        </svg>
      </span>
      <span v-if="currentStepItem" class="todo-strip-status">
        {{ paused ? $t('chatUi.todoPaused') : getStatusLabel(currentStepItem.status) }}
      </span>
      <span class="strip-title todo-strip-title">
        <span :key="currentStepTitle" class="todo-step">{{ currentStepTitle }}</span>
      </span>
      <span class="todo-strip-count">{{ completedCount }}/{{ items.length }}</span>
      <ChevronUp class="strip-chevron size-4" aria-hidden="true" />
    </UiButton>

    <Transition name="todo-float" @before-leave="element => element.setAttribute('inert', '')">
      <div v-if="!collapsed" :id="detailId" class="task-detail todo-detail">
        <div class="todo-scroll">
          <div v-for="item in items" :key="item.id" class="todo-item" :class="item.status">
            <Check v-if="item.status === 'completed'" class="size-4" aria-hidden="true" />
            <CircleDot v-else-if="item.status === 'in-progress'" class="size-4" aria-hidden="true" />
            <Circle v-else class="size-4" aria-hidden="true" />
            <span class="todo-item-title">{{ item.title }}</span>
            <span class="todo-item-status">
              {{ paused && item.status === 'in-progress' ? $t('chatUi.todoPaused') : getStatusLabel(item.status) }}
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.todo-shell { display: contents; }

.todo-progress {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--ui-accent-ink);
}

.todo-progress.paused { color: var(--ui-muted); }
.todo-progress.complete { color: var(--app-success); }
.todo-progress:not(.paused, .complete) + .todo-strip-status { color: var(--ui-accent-ink); }

.todo-step {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}

.todo-detail {
  position: absolute;
  inset-inline: 0;
  bottom: calc(100% + 6px);
  overflow: hidden;
  border-radius: var(--ui-radius-card);
  background: color-mix(in srgb, var(--ui-composer) 94%, transparent);
  backdrop-filter: blur(10px) saturate(1.06);
  box-shadow: inset 0 0 0 1px var(--separator), var(--ui-shadow-floating);
}

.todo-scroll {
  max-height: min(260px, 38vh);
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.todo-item {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  padding: 8px 10px;
  @apply text-ui-caption text-muted-foreground;
}

.todo-item-title {
  color: var(--app-text-strong);
  overflow-wrap: anywhere;
}

.todo-item.in-progress {
  background: color-mix(in srgb, var(--ui-accent-ink) 10%, transparent);
  color: var(--ui-accent-ink);
  border-radius: var(--ui-radius-control);
}

.todo-item.in-progress .todo-item-title { font-weight: 600; }
.todo-item.completed svg { color: var(--app-success); }
.todo-item.completed .todo-item-title { color: var(--ui-muted); }

@media (prefers-reduced-motion: no-preference) {
  .todo-float-enter-active {
    transition: opacity 160ms ease-out, transform 280ms cubic-bezier(.2, 1.28, .4, 1);
  }

  .todo-float-leave-active {
    transition: opacity 140ms ease-in, transform 160ms ease-in;
  }

  .todo-float-enter-from,
  .todo-float-leave-to {
    opacity: 0;
    transform: translateY(8px);
  }

  .todo-live { animation: running 2.2s ease-in-out infinite; }
  .todo-arc { transition: stroke-dashoffset 320ms ease; }
  .todo-step { animation: next-step 180ms ease-out; }
}

@keyframes running { 50% { opacity: .25; } }

@keyframes next-step {
  from { opacity: 0; transform: translateY(4px); }
}

@container task (max-width: 360px) {
  .todo-strip-status { display: none; }
}
</style>
