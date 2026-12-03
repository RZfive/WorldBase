<script setup lang="ts">
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { ref } from 'vue'
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'sudo_password_request' }>
}>()

const emit = defineEmits<{
  (e: 'respondSudoPassword', requestId: string, password: string | null): void
}>()

const passwordInput = ref('')
const localStatus = ref<'pending' | 'submitted' | 'canceled'>(props.block.status)

function onConfirm () {
  if (localStatus.value !== 'pending') return
  localStatus.value = 'submitted'
  emit('respondSudoPassword', props.block.requestId, passwordInput.value)
  passwordInput.value = ''
}

function onCancel () {
  if (localStatus.value !== 'pending') return
  localStatus.value = 'canceled'
  emit('respondSudoPassword', props.block.requestId, null)
}

/** Display a truncated command — avoids showing very long strings in the block. */
function truncate (str: string, max = 120): string {
  return str.length > max ? str.slice(0, max) + '…' : str
}
</script>

<template>
  <div
    class="message-event-card sudo-password-card"
    :class="localStatus"
  >
    <div class="sudo-icon-row">
      <div class="sudo-icon" :class="localStatus">
        <!-- Key icon for pending -->
        <svg v-if="localStatus === 'pending'" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>
        </svg>
        <!-- Check icon for submitted -->
        <svg v-else-if="localStatus === 'submitted'" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
          <polyline points="22 4 12 14.01 9 11.01"/>
        </svg>
        <!-- X icon for canceled -->
        <svg v-else width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"/>
          <line x1="15" y1="9" x2="9" y2="15"/>
          <line x1="9" y1="9" x2="15" y2="15"/>
        </svg>
      </div>
      <div class="sudo-label-group">
        <span class="sudo-badge">{{ $t('chatUi.sudoPassword') }}</span>
        <span class="sudo-status" :class="localStatus">
          <UiIconText :text="localStatus === 'submitted' ? $t('chatUi.sudoSubmitted') : (localStatus === 'canceled' ? $t('chatUi.sudoCanceled') : $t('chatUi.sudoWaitingInput'))" />
        </span>
      </div>
    </div>

    <div class="sudo-command-label">{{ $t('chatUi.sudoCommandRequiresPermissionColon') }}</div>
    <pre class="sudo-command-preview">{{ truncate(props.block.command) }}</pre>

    <template v-if="localStatus === 'pending'">
      <div class="sudo-input-row">
        <UiInput as-child><input
          v-model="passwordInput"
          class="sudo-password-input"
          type="password"
          :placeholder="$t('chatUi.sudoPasswordPlaceholder')"
          autocomplete="current-password"
          @keydown.enter="onConfirm"
          @keydown.esc="onCancel"
        /></UiInput>
      </div>
      <div class="sudo-actions">
        <UiButton variant="secondary" size="sm" class="sudo-btn cancel" type="button" @click="onCancel">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <line x1="18" y1="6" x2="6" y2="18"/>
            <line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
          {{ $t('common.cancel') }}
        </UiButton>
        <UiButton variant="default" size="sm" class="sudo-btn confirm" type="button" @click="onConfirm">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"/>
          </svg>
          {{ $t('common.confirm') }}
        </UiButton>
      </div>
    </template>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.message-event-card {
  width: min(100%, var(--chat-event-card-max, 1080px));
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-dialog)];
  background: var(--ui-surface);
  box-shadow: none;
  overflow: hidden;
}

.sudo-password-card {
  position: relative;
  padding: 18px 20px;
  border-color: rgba(245, 158, 11, 0.35);
  transition: border-color 0.3s ease;
}

.sudo-password-card.pending {
  border-color: rgba(245, 158, 11, 0.45);
  box-shadow: none;
}

/* Pulse ring: animates opacity on a static inset ring instead of `box-shadow`,
   so the breath runs on the compositor rather than re-blurring every frame. */
.sudo-password-card.pending::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  box-shadow: none;
  pointer-events: none;
  animation: sudo-pulse 2s ease-in-out infinite;
}

.sudo-password-card.submitted {
  border-color: rgba(34, 197, 94, 0.3);
}

.sudo-password-card.canceled {
  border-color: rgba(239, 68, 68, 0.25);
  opacity: 0.75;
}

@keyframes sudo-pulse {
  0%, 100% { opacity: 0; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .sudo-password-card.pending::after { animation: none; opacity: 0.6; }
}

.sudo-icon-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.sudo-icon {
  width: 42px;
  height: 42px;
  @apply rounded-md;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.sudo-icon.pending {
  background: rgba(245, 158, 11, 0.12);
  @apply text-[#f59e0b];
}

.sudo-icon.submitted {
  background: rgba(34, 197, 94, 0.12);
  @apply text-[#22c55e];
}

.sudo-icon.canceled {
  background: rgba(239, 68, 68, 0.12);
  @apply text-[#ef4444];
}

.sudo-label-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sudo-badge {
  display: inline-flex;
  align-items: center;
  @apply text-ui-caption font-bold text-(--app-text-strong);
}

.sudo-status {
  @apply text-ui-caption;
}

.sudo-status.pending { @apply text-[#f59e0b] font-semibold; }
.sudo-status.submitted { @apply text-[#22c55e]; }
.sudo-status.canceled { @apply text-[#ef4444]; }

.sudo-command-label {
  margin-top: 14px;
  @apply text-ui-caption text-(--app-text-soft);
}

.sudo-command-preview {
  margin: 8px 0 0;
  padding: 10px 14px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-subtle)] text-(--app-text-soft) text-ui-caption;
  font-family: 'SF Mono', 'Fira Code', 'Cascadia Code', monospace;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.sudo-input-row {
  margin-top: 14px;
}

.sudo-password-input {
  width: 100%;
  box-sizing: border-box;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.sudo-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 14px;
}

.sudo-btn {
  display: inline-flex;
  min-width: 90px;
  @apply cursor-pointer;
  transition: all 0.15s ease;
}

.sudo-btn.cancel:hover {
  @apply text-[#ef4444];
}
</style>
