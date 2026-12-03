<script setup lang="ts">
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'
import { ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  title: string
  meta?: string
  detail?: string
  /** Target path for a file-tool row; makes `fileLabel` a click-to-open link. */
  filePath?: string
  /** Visible label of the click-to-open link (usually the clamped file path). */
  fileLabel?: string
  status?: 'running' | 'completed' | 'failed' | 'neutral'
  defaultExpanded?: boolean
  collapseOnSettle?: boolean
}>(), {
  meta: '',
  detail: '',
  filePath: '',
  fileLabel: '',
  status: 'neutral',
  defaultExpanded: false,
  collapseOnSettle: false
})

const emit = defineEmits<{
  (e: 'openFilePath', filePath: string): void
}>()

function openFile (): void {
  if (props.filePath) emit('openFilePath', props.filePath)
}

const expanded = ref(props.defaultExpanded)
const slots = defineSlots<{
  default?: () => unknown
  meta?: () => unknown
}>()
function toggleExpanded (): void {
  if (!slots.default) return
  expanded.value = !expanded.value
}

watch(
  () => props.defaultExpanded,
  (shouldExpand) => {
    if (shouldExpand) expanded.value = true
  }
)

watch(() => props.status, (status, previousStatus) => {
  if (props.collapseOnSettle && previousStatus === 'running' && status !== 'running') expanded.value = false
})
</script>

<template>
  <section class="execution-disclosure" :class="[props.status, { expanded }]">
    <UiButton variant="ghost" size="row"
      class="execution-summary"
      type="button"
      :disabled="!$slots.default"
      :aria-expanded="expanded"
      @click="toggleExpanded"
    >
      <span class="execution-dot" aria-hidden="true" />
      <span class="execution-title"><UiIconText :text="props.title" /></span>
      <span
        v-if="props.fileLabel"
        class="execution-file-link"
        role="link"
        tabindex="0"
        @click.stop="openFile"
        @keydown.enter.stop.prevent="openFile"
      >{{ props.fileLabel }}</span>
      <slot name="meta">
        <span v-if="props.meta" class="execution-meta">{{ props.meta }}</span>
      </slot>
      <span v-if="props.detail" class="execution-detail"><UiIconText :text="props.detail" /></span>
      <span v-if="$slots.default" class="execution-chevron" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </span>
    </UiButton>

    <div v-if="expanded && $slots.default" class="execution-body">
      <slot />
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.execution-disclosure {
  box-sizing: border-box;
  width: min(100%, var(--chat-event-card-max, 1080px));
  max-width: 100%;
  min-width: 0;
  @apply text-muted-foreground;
}

.execution-summary {
  width: 100%;
  min-height: 32px;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 9px;
  /* Visually weakened (design v1.7): translucent muted surface, hairline
     border, no shadow — the row reads as part of the flow, not a card. */
  @apply cursor-pointer;
}

.execution-summary:disabled { @apply cursor-default; }
.execution-summary:hover:not(:disabled) .execution-title,
.execution-summary:hover:not(:disabled) .execution-detail { @apply text-foreground; }
.execution-summary:hover:not(:disabled) .execution-chevron,
.execution-summary:focus-visible:not(:disabled) .execution-chevron,
.execution-disclosure.expanded > .execution-summary > .execution-chevron { opacity: 1; }

.execution-dot {
  width: 6px;
  height: 6px;
  @apply rounded-[999px]; corner-shape: round;
  flex: 0 0 auto;
  @apply [background:var(--app-border-strong)];
}
.execution-disclosure.running .execution-dot {
  @apply [background:var(--app-accent)];
  animation: execution-dot-pulse 1.15s ease-in-out infinite;
}
.execution-disclosure.completed .execution-dot { @apply [background:var(--app-success)]; }
.execution-disclosure.failed .execution-dot { @apply [background:var(--app-danger)]; }

@keyframes execution-dot-pulse {
  0%, 100% { transform: scale(0.85); opacity: 0.7; }
  50% { transform: scale(1.2); opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .execution-disclosure.running .execution-dot {
    animation: none;
  }
}
.execution-title {
  flex: 0 0 auto;
  max-width: 42%;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-(--app-text-strong) font-semibold;
}
.execution-meta { flex: 0 0 auto; @apply text-muted-foreground whitespace-nowrap; }
.execution-meta::before { content: '·'; margin-right: 7px; }
/* Click-to-open file name on file-operation rows. The row itself stays a
   disclosure toggle; the path is a separate affordance inside it. */
.execution-file-link {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 52%;
  margin-left: 7px;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-(--app-accent-strong);
  text-decoration: underline;
  text-decoration-style: dotted;
  text-underline-offset: 2px;
  @apply cursor-pointer;
}
.execution-file-link:hover { @apply text-ui-accent; text-decoration-style: solid; }
.execution-detail {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-muted-foreground;
}
.execution-chevron {
  margin-left: auto;
  flex: 0 0 auto;
  @apply text-(--app-text-faint) text-ui-dialog;
  opacity: 0.8;
  transform: rotate(0deg);
}
/* Only the row's own chevron rotates; nested tool rows keep theirs collapsed. */
.execution-disclosure.expanded > .execution-summary > .execution-chevron { transform: rotate(90deg); }
.execution-body {
  margin-top: 6px;
  padding: 10px 12px 11px;
  /* Soft tint instead of a stark white card — the trace reads as part of the
     flow, not a modal dropped into it. */
  border: none;
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-panel-muted) 44%, transparent);
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.execution-disclosure.failed .execution-title { @apply text-(--app-danger-strong); }
</style>
