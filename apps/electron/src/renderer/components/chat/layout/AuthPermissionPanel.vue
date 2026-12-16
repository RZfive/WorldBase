<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AuthRequestPayload } from '../panel/types'
import { translateAuthDetail, translateAuthTitle } from '../auth-i18n'

const props = defineProps<{
  request: AuthRequestPayload
  pendingCount: number
  /** Controlled by the attention-zone accordion; undefined keeps the panel
      self-managed (standalone usage). */
  expanded?: boolean
}>()

const emit = defineEmits<{
  (e: 'respond', requestId: string, approved: boolean): void
  (e: 'toggle'): void
}>()

const collapsed = ref(false)
const { t } = useI18n()
const translatedTitle = computed(() => translateAuthTitle(props.request.title, t))
const translatedDetail = computed(() => translateAuthDetail(props.request.detail, t))
const reviewing = computed(() => props.request.reviewStatus === 'reviewing')
const statusLabel = computed(() => t(reviewing.value ? 'chatUi.authReviewing'
  : props.request.reviewStatus === 'manual' ? 'chatUi.authReviewManual' : 'chatUi.waitingAuth'))

// The attention-zone accordion owns expansion when wired up; follow it.
watch(
  () => props.expanded,
  (value) => {
    if (typeof value === 'boolean') collapsed.value = !value
  },
  { immediate: true }
)

// Reset to expanded whenever a brand-new request takes the foreground so the user
// always sees the action they need to approve without an extra click.
watch(
  () => props.request.requestId,
  () => {
    if (props.expanded === undefined) collapsed.value = false
  },
  { immediate: true }
)

function approve () {
  emit('respond', props.request.requestId, true)
}

function deny () {
  emit('respond', props.request.requestId, false)
}

function toggleCollapsed (): void {
  collapsed.value = !collapsed.value
  emit('toggle')
}
</script>

<template>
  <section class="auth-shell" :class="{ reviewing }" :aria-label="$t('chatUi.pendingToolAuth')">
    <div class="auth-float" :class="{ expanded: !collapsed }">
      <Transition name="auth-expand">
        <div v-if="!collapsed" class="auth-detail">
          <div class="auth-detail-head">
            <span v-if="reviewing" class="auth-review-hint">{{ t('chatUi.authReviewHint') }}</span>
            <span v-else>{{ $t('chatUi.operationAuth') }}</span>
            <span v-if="props.pendingCount > 1">{{ $t('chatUi.pendingQueue', { count: props.pendingCount }) }}</span>
            <span v-else-if="!reviewing">{{ statusLabel }}</span>
          </div>

          <div class="auth-detail-title">{{ translatedTitle }}</div>
          <pre class="auth-detail-body">{{ translatedDetail }}</pre>

          <!-- A review may finish between pointerdown and click. Never let
               that click approve the next request in the queue. -->
          <div :key="props.request.requestId" class="auth-actions">
            <UiButton variant="destructive" size="sm" class="auth-btn deny" type="button" @click="deny">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"/>
                <line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
              {{ $t('chatUi.deny') }}
            </UiButton>
            <UiButton variant="default" size="sm" class="auth-btn allow" type="button" @click="approve">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="20 6 9 17 4 12"/>
              </svg>
              {{ $t('chatUi.allowExecution') }}
            </UiButton>
          </div>
        </div>
      </Transition>

      <UiButton variant="ghost" size="row"
        class="auth-strip"
        type="button"
        :aria-expanded="!collapsed"
        @click="toggleCollapsed"
      >
        <span class="auth-strip-status">{{ statusLabel }}</span>
        <span class="auth-strip-title">{{ translatedTitle }}</span>
        <span v-if="props.pendingCount > 1" class="auth-strip-count">{{ props.pendingCount }}</span>
        <span class="auth-toggle" :class="{ collapsed }" aria-hidden="true">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </span>
      </UiButton>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.auth-shell {
  --auth-panel-max-width: 560px;
  position: static;
  z-index: 0;
  height: auto;
  width: 100%;
  max-width: 100%;
  margin: 0;
  padding: 0;
  box-sizing: border-box;
  pointer-events: none;
}

.auth-float {
  position: static;
  width: min(
    var(--auth-panel-max-width),
    var(--chat-message-track-max, 980px),
    calc(100% - var(--chat-message-gutter, 28px) - var(--chat-message-gutter, 28px))
  );
  max-width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: stretch;
  box-sizing: border-box;
  pointer-events: auto;
}

.auth-strip {
  width: 100%;
  height: 36px;
  min-width: 0;
  padding: 0 8px 0 10px;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  gap: 8px;
  align-items: center;
  border-radius: var(--ui-radius-card);
  background: color-mix(in srgb, var(--ui-composer) 94%, transparent);
  -webkit-backdrop-filter: blur(10px) saturate(1.06);
  backdrop-filter: blur(10px) saturate(1.06);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-check-border) 12%, transparent);
  @apply cursor-pointer;
}

.auth-strip-status {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  @apply rounded-[var(--ui-radius-sm)];
  border: 1px solid color-mix(in srgb, var(--app-warning) 20%, var(--app-border-strong));
  background: var(--app-warning-soft);
  color: var(--app-warning);
  @apply text-ui-caption;
  font-weight: 600;
  @apply whitespace-nowrap;
}

.reviewing .auth-strip-status {
  background: var(--app-accent-soft);
  color: var(--ui-accent-ink);
}

.reviewing .auth-strip-status,
.reviewing .auth-detail {
  border-color: color-mix(in srgb, var(--ui-accent-ink) 20%, var(--app-border-strong));
}

.auth-detail-head .auth-review-hint {
  color: var(--ui-accent-ink);
  font-weight: 500;
  text-transform: none;
}

.auth-strip-title {
  min-width: 0;
  @apply text-(--app-text-strong) whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis text-ui-caption font-bold;
}

.auth-strip-count {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  @apply rounded-[var(--ui-radius-sm)];
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)] text-muted-foreground text-ui-caption;
  font-weight: 800;
  @apply whitespace-nowrap;
}

.auth-toggle {
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[var(--ui-radius-sm)];
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)] text-muted-foreground;
  transition:
    transform 0.18s ease,
    color 0.18s ease,
    border-color 0.18s ease;
}

.auth-toggle.collapsed {
  transform: rotate(180deg);
}

.auth-detail {
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--app-warning) 20%, var(--app-border-strong));
  @apply rounded-md [background:var(--app-panel)];
  overflow: hidden;
}

.auth-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
  @apply text-muted-foreground text-ui-caption;
  font-weight: 800;
  letter-spacing: normal;
  @apply uppercase;
}

.auth-detail-title {
  @apply text-ui-caption font-semibold text-(--app-text-strong);
  line-height: 1.5;
  margin-bottom: 8px;
}

.auth-detail-body {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-muted)] text-(--app-text-soft) text-ui-caption;
  font-family: 'SF Mono', 'Fira Code', 'Cascadia Code', monospace;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: min(180px, 32vh);
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.auth-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--app-border);
}

.auth-btn {
  display: inline-flex;
  min-width: 96px;
  @apply cursor-pointer;
  transition: all 0.15s ease;
}

.auth-btn.deny:hover {
  color: var(--app-danger, #ef4444);
}

.auth-expand-enter-active,
.auth-expand-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
  transform-origin: bottom center;
}

.auth-expand-enter-from,
.auth-expand-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.98);
}

</style>
