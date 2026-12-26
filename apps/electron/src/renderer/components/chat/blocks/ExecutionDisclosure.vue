<script setup lang="ts">
import { watch } from 'vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'

const props = withDefaults(defineProps<{
  title: string
  icon?: string
  meta?: string
  detail?: string
  hint?: string
  filePath?: string
  pathDetail?: boolean
  status?: 'running' | 'completed' | 'failed' | 'neutral'
  collapseOnSettle?: boolean
}>(), {
  status: 'neutral'
})

const emit = defineEmits<{
  (e: 'openFilePath', filePath: string): void
}>()

// The user owns the open state, even when a running step fails.
const expanded = defineModel<boolean>('expanded', { default: false })
const slots = defineSlots<{
  default?: () => unknown
  meta?: () => unknown
  actions?: () => unknown
}>()

function toggleExpanded (): void {
  if (slots.default) expanded.value = !expanded.value
}

watch(() => props.status, (status, previousStatus) => {
  if (props.collapseOnSettle && previousStatus === 'running' && status !== 'running') expanded.value = false
})
</script>

<template>
  <section class="execution-disclosure" :class="[props.status, { expanded }]">
    <UiButton variant="ghost" size="row"
      class="execution-summary"
      :class="{ 'with-hint': hint }"
      :as="filePath ? 'div' : 'button'"
      :type="filePath ? undefined : 'button'"
      :disabled="!$slots.default"
      :aria-expanded="$slots.default && !filePath ? expanded : undefined"
      :title="[title, detail, meta, hint].filter(Boolean).join(' · ')"
      @click="toggleExpanded"
    >
      <!-- A workspace file has two independent keyboard targets. The toggle
           covers the row, with the filename button above it. -->
      <UiButton v-if="filePath" variant="ghost" size="inline" type="button"
        class="file-row-toggle" :aria-expanded="expanded" :aria-label="[title, filePath, hint].filter(Boolean).join(' · ')"
      />
      <UiIcon v-if="icon" :name="icon" class="execution-icon" />
      <span v-else class="execution-dot" aria-hidden="true" />
      <span class="execution-title"><UiIconText :text="title" /></span>
      <UiButton
        v-if="filePath"
        type="button" variant="link" size="inline"
        class="execution-file-link path-detail"
        :data-file-path="filePath"
        :title="filePath + ' · ' + $t('chatUi.clickToOpenHint')"
        @click.stop="emit('openFilePath', filePath)"
      ><bdi dir="ltr">{{ detail || filePath }}</bdi></UiButton>
      <span v-else-if="detail" class="execution-detail" :class="{ 'path-detail': pathDetail }">
        <bdi v-if="pathDetail" dir="ltr">{{ detail }}</bdi>
        <template v-else>{{ detail }}</template>
      </span>
      <slot name="meta">
        <span v-if="meta" class="execution-meta">{{ meta }}</span>
      </slot>
      <UiIcon v-if="$slots.default" name="chevron-right" class="execution-chevron" />
      <span v-if="hint" class="execution-hint">{{ hint }}</span>
    </UiButton>
    <slot name="actions" />

    <div v-if="expanded && $slots.default" class="execution-body">
      <slot />
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.execution-disclosure {
  box-sizing: border-box;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  width: min(100%, var(--chat-event-card-max, 1080px));
  max-width: 100%;
  min-width: 0;
  @apply text-muted-foreground;
}

.execution-summary {
  position: relative;
  width: 100%;
  min-height: 32px;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 7px;
  color: inherit;
  font-size: var(--text-ui-body);
  font-variant-numeric: tabular-nums;
}

.execution-summary:disabled { cursor: default; opacity: 1; }
.execution-summary:hover:not(:disabled),
.execution-summary:focus-visible { color: var(--app-text-strong); }

.execution-summary.with-hint {
  display: grid;
  grid-template-columns: auto fit-content(44%) minmax(0, 1fr) auto auto;
  row-gap: 2px;
}
.execution-hint {
  grid-area: 2 / 2 / 3 / -2;
  min-width: 0;
  font-size: var(--text-ui-caption);
  font-weight: 400;
  line-height: 1.5;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--app-text-muted);
}
.with-hint > .execution-title { max-width: 100%; }
.with-hint > .execution-file-link { justify-self: start; max-width: 100%; }
.with-hint > .execution-meta { grid-column: 4; max-width: 28cqi; }
.with-hint > .execution-chevron { grid-column: -2; }
.failed > .execution-summary > .execution-hint { color: var(--app-danger); }

.execution-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  margin-inline: 4px;
  flex: none;
  background: currentColor;
}

.execution-icon { flex: none; }
.running > .execution-summary > :is(.execution-icon, .execution-dot) {
  color: var(--app-accent-strong);
  animation: execution-pulse 1.6s ease-in-out infinite;
}
.failed > .execution-summary > :is(.execution-icon, .execution-dot, .execution-meta) {
  color: var(--app-danger);
}

.execution-title,
.execution-detail,
.execution-file-link,
.execution-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.execution-title {
  flex: none;
  max-width: min(58%, max(3em, 100% - 140px));
  color: var(--app-text-soft);
  font-weight: 500;
}
.execution-detail, .execution-file-link { flex: 0 1 auto; }
.file-row-toggle {
  position: absolute;
  inset: 0;
  border-radius: inherit;
}
.file-row-toggle:hover { background: transparent; }
/* Clip long paths at the directory end, keeping filename and line number. */
.path-detail { direction: rtl; text-align: left; }
.execution-file-link {
  display: block;
  position: relative;
  color: var(--app-accent-strong);
  text-decoration: underline dotted;
  text-underline-offset: 3px;
}
.execution-file-link:hover, .execution-file-link:focus-visible { text-decoration-style: solid; }
.execution-meta {
  margin-left: auto;
  flex: 0 1 auto;
  max-width: 32%;
  font-size: var(--text-ui-caption);
}
.execution-chevron {
  flex: none;
  opacity: .7;
  transition: transform 140ms ease;
}
.expanded > .execution-summary > .execution-chevron { transform: rotate(90deg); }
.execution-body {
  grid-column: 1 / -1;
  margin: 3px 0 4px 14px;
  padding: 8px 12px;
  border-left: 1px solid var(--app-border-strong);
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

@keyframes execution-pulse {
  50% { opacity: .48; }
}
@media (prefers-reduced-motion: reduce) {
  .running > .execution-summary > :is(.execution-icon, .execution-dot) { animation: none; }
  .execution-chevron { transition: none; }
}
</style>
