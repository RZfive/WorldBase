<script setup lang="ts">
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { ref, watch } from 'vue'
import type { SudoPasswordRequestPayload } from '../panel/types'

const props = defineProps<{
  request: SudoPasswordRequestPayload
  pendingCount: number
  /** Controlled by the attention-zone accordion; undefined keeps the panel
      self-managed (standalone usage). */
  expanded?: boolean
}>()

const emit = defineEmits<{
  (e: 'respond', requestId: string, password: string | null): void
  (e: 'toggle'): void
}>()

const collapsed = ref(false)
const passwordInput = ref('')

// The attention-zone accordion owns expansion when wired up; follow it.
watch(
  () => props.expanded,
  (value) => {
    if (typeof value === 'boolean') collapsed.value = !value
  },
  { immediate: true }
)

// Reset to expanded + clear any stale input whenever a new request takes the foreground.
watch(
  () => props.request.requestId,
  () => {
    passwordInput.value = ''
    if (props.expanded === undefined) collapsed.value = false
  },
  { immediate: true }
)

function truncate (str: string, max = 160): string {
  return str.length > max ? str.slice(0, max) + '…' : str
}

function confirm () {
  if (!passwordInput.value) return
  emit('respond', props.request.requestId, passwordInput.value)
  passwordInput.value = ''
}

function cancel () {
  emit('respond', props.request.requestId, null)
  passwordInput.value = ''
}

function toggleCollapsed (): void {
  collapsed.value = !collapsed.value
  emit('toggle')
}
</script>

<template>
  <section class="sudo-shell" :aria-label="$t('chatUi.sudoPendingAria')">
    <div class="sudo-float" :class="{ expanded: !collapsed }">
      <Transition name="sudo-expand">
        <div v-if="!collapsed" class="sudo-detail">
          <div class="sudo-detail-head">
            <span>{{ $t('chatUi.sudoPassword') }}</span>
            <span v-if="props.pendingCount > 1">{{ $t('chatUi.sudoPendingQueue', { count: props.pendingCount }) }}</span>
            <span v-else><UiIconText :text="$t('chatUi.sudoWaitingInput')" /></span>
          </div>

          <div class="sudo-detail-title">{{ $t('chatUi.sudoCommandRequiresPermission') }}</div>
          <pre class="sudo-detail-body">{{ truncate(props.request.command) }}</pre>

          <div class="sudo-input-row">
            <UiInput as-child><input
              v-model="passwordInput"
              class="sudo-password-input"
              type="password"
              :placeholder="$t('chatUi.sudoPasswordPlaceholderEllipsis')"
              autocomplete="current-password"
              @keydown.enter="confirm"
              @keydown.esc="cancel"
            /></UiInput>
          </div>

          <div class="sudo-actions">
            <UiButton variant="secondary" size="sm" class="sudo-btn cancel" type="button" @click="cancel">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"/>
                <line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
              {{ $t('common.cancel') }}
            </UiButton>
            <UiButton variant="default" size="sm"
              class="sudo-btn confirm"
              type="button"
              :disabled="!passwordInput"
              @click="confirm"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="20 6 9 17 4 12"/>
              </svg>
              {{ $t('common.confirm') }}
            </UiButton>
          </div>
        </div>
      </Transition>

      <UiButton variant="ghost" size="row"
        class="sudo-strip"
        type="button"
        :aria-expanded="!collapsed"
        @click="toggleCollapsed"
      >
        <span class="sudo-strip-status">{{ $t('chatUi.sudoPassword') }}</span>
        <span class="sudo-strip-title">{{ truncate(props.request.command, 60) }}</span>
        <span v-if="props.pendingCount > 1" class="sudo-strip-count">{{ props.pendingCount }}</span>
        <span class="sudo-toggle" :class="{ collapsed }" aria-hidden="true">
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

.sudo-shell {
  --sudo-panel-max-width: 560px;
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

.sudo-float {
  position: static;
  width: min(
    var(--sudo-panel-max-width),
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

.sudo-strip {
  width: 100%;
  height: 36px;
  min-width: 0;
  padding: 0 8px 0 10px;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  gap: 8px;
  align-items: center;
  @apply cursor-pointer;
}

@keyframes sudo-strip-pulse {
  0%, 100% { box-shadow: 0 -10px 28px rgba(0, 0, 0, 0.16), 0 0 0 0 rgba(239, 68, 68, 0); }
  50% { box-shadow: 0 -10px 28px rgba(0, 0, 0, 0.16), 0 0 0 3px rgba(239, 68, 68, 0.18); }
}

.sudo-strip-status {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  @apply rounded-[var(--ui-radius-sm)];
  border: 1px solid color-mix(in srgb, #ef4444 40%, var(--app-border-strong));
  background: rgba(239, 68, 68, 0.16);
  @apply text-[#b91c1c] text-ui-caption;
  font-weight: 800;
  @apply whitespace-nowrap;
}

:global(:root[data-theme='dark'] .sudo-strip-status) {
  @apply text-[#fca5a5];
}

.sudo-strip-title {
  min-width: 0;
  @apply text-(--app-text-strong) whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis text-ui-caption;
  font-family: 'SF Mono', 'Fira Code', 'Cascadia Code', monospace;
  @apply font-bold;
}

.sudo-strip-count {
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

.sudo-toggle {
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

.sudo-toggle.collapsed {
  transform: rotate(180deg);
}

.sudo-detail {
  padding: 12px;
  border: 1px solid color-mix(in srgb, #ef4444 38%, var(--app-border-strong));
  @apply rounded-md [background:var(--app-panel)];
  overflow: hidden;
}

.sudo-detail-head {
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

.sudo-detail-title {
  @apply text-ui-caption font-semibold text-(--app-text-strong);
  line-height: 1.5;
  margin-bottom: 8px;
}

.sudo-detail-body {
  margin: 0 0 12px;
  padding: 10px 12px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-muted)] text-(--app-text-soft) text-ui-caption;
  font-family: 'SF Mono', 'Fira Code', 'Cascadia Code', monospace;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: min(140px, 28vh);
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.sudo-input-row {
  margin-bottom: 12px;
}

.sudo-password-input {
  width: 100%;
  box-sizing: border-box;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.sudo-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--app-border);
}

.sudo-btn {
  display: inline-flex;
  min-width: 96px;
  @apply cursor-pointer;
  transition: all 0.15s ease;
}

.sudo-btn.cancel:hover {
  @apply text-[#ef4444];
}

.sudo-btn.confirm:disabled {
  opacity: 0.5;
  @apply cursor-not-allowed;
}

.sudo-expand-enter-active,
.sudo-expand-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
  transform-origin: bottom center;
}

.sudo-expand-enter-from,
.sudo-expand-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.98);
}

</style>
