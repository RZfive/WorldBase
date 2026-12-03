<script setup lang="ts">
import UiDialogFrame from '../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../ui/dialog/DialogSurface.vue'
import UiButton from '../ui/button/Button.vue'
import { computed, ref, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { emitAuthResolution, onAuthResolution } from '../../utils/auth-events'
import { translateAuthDetail, translateAuthTitle } from '../chat/auth-i18n'

interface AuthRequest {
  requestId: string
  conversationId?: string
  sessionId?: string
  title: string
  detail: string
}

const currentRequest = ref<AuthRequest | null>(null)
const queuedRequests = ref<AuthRequest[]>([])
const { t } = useI18n()
const translatedTitle = computed(() => currentRequest.value ? translateAuthTitle(currentRequest.value.title, t) : '')
const translatedDetail = computed(() => currentRequest.value ? translateAuthDetail(currentRequest.value.detail, t) : '')
let cleanup: (() => void) | null = null
let responseCleanup: (() => void) | null = null

function handleAuthRequest (request: AuthRequest) {
  if (currentRequest.value?.requestId === request.requestId) return
  if (queuedRequests.value.some(item => item.requestId === request.requestId)) return

  if (!currentRequest.value) {
    currentRequest.value = request
    return
  }

  queuedRequests.value.push(request)
}

function handleAuthResolution (payload: { requestId: string }) {
  if (currentRequest.value?.requestId === payload.requestId) {
    currentRequest.value = queuedRequests.value.shift() ?? null
    return
  }

  queuedRequests.value = queuedRequests.value.filter(item => item.requestId !== payload.requestId)
}

function respond (approved: boolean) {
  const requestId = currentRequest.value?.requestId
  if (!requestId) return

  emitAuthResolution({ requestId, approved })
  window.electronAPI?.respondAuth(requestId, approved)
}

onMounted(() => {
  if (window.electronAPI?.onAuthRequest) {
    cleanup = window.electronAPI.onAuthRequest(handleAuthRequest)
  }

  responseCleanup = onAuthResolution(handleAuthResolution)
})

onUnmounted(() => {
  cleanup?.()
  responseCleanup?.()
})
</script>

<template>
  <Teleport to="body">
    <UiDialogFrame :escape-dismiss="false" :open="Boolean(currentRequest)" @close="respond(false)"><template #title v-if="currentRequest">{{ translatedTitle }}</template><Transition name="auth-fade">
      <div v-if="currentRequest" class="auth-overlay" @click.self="respond(false)">
        <UiDialogSurface><div class="auth-dialog">
          <div class="auth-icon">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
            </svg>
          </div>
          <h3 class="auth-title">{{ translatedTitle }}</h3>
          <pre class="auth-detail">{{ translatedDetail }}</pre>
          <div class="auth-actions">
            <UiButton variant="destructive" size="sm" class="auth-btn deny" @click="respond(false)">
              {{ $t('appShell.deny') }}
            </UiButton>
            <UiButton variant="default" size="sm" class="auth-btn allow" @click="respond(true)">
              {{ $t('appShell.allow') }}
            </UiButton>
          </div>
        </div></UiDialogSurface>
      </div>
    </Transition></UiDialogFrame>
  </Teleport>
</template>

<style scoped>
@reference '../../../tailwind.css';

.auth-overlay {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

.auth-dialog {
  background: var(--color-bg-primary, #1e1e2e);
  border: 1px solid var(--color-border, rgba(255, 255, 255, 0.1));
  @apply rounded-lg;
  padding: 28px 32px;
  max-width: 440px;
  width: 90%;
  box-shadow: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
}

.auth-icon {
  width: 56px;
  height: 56px;
  @apply rounded-[50%]; corner-shape: round;
  background: rgba(245, 158, 11, 0.12);
  @apply text-[#f59e0b];
  display: flex;
  align-items: center;
  justify-content: center;
}

.auth-title {
  margin: 0;
  @apply text-ui-dialog font-semibold;
  color: var(--color-text-ui-accent, #e2e8f0);
  @apply text-center;
}

.auth-detail {
  margin: 0;
  padding: 14px 16px;
  background: var(--color-bg-secondary, rgba(255, 255, 255, 0.04));
  border: 1px solid var(--color-border, rgba(255, 255, 255, 0.06));
  @apply rounded-[var(--ui-radius-control)] text-ui-body;
  font-family: 'SF Mono', 'Fira Code', 'Cascadia Code', monospace;
  color: var(--color-text-secondary, #94a3b8);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 200px;
  overflow-y: auto;
  width: 100%;
  line-height: 1.6;
}

.auth-actions {
  display: flex;
  gap: 12px;
  width: 100%;
  margin-top: 4px;
}

.auth-btn {
  flex: 1;
  @apply cursor-pointer;
  transition: all 0.15s ease;
}

.auth-btn.deny:hover {
  @apply text-[#ef4444];
}

/* Transition */
.auth-fade-enter-active,
.auth-fade-leave-active {
  transition: opacity 0.2s ease;
}

.auth-fade-enter-active .auth-dialog,
.auth-fade-leave-active .auth-dialog {
  transition: transform 0.2s ease, opacity 0.2s ease;
}

.auth-fade-enter-from,
.auth-fade-leave-to {
  opacity: 0;
}

.auth-fade-enter-from .auth-dialog,
.auth-fade-leave-to .auth-dialog {
  transform: scale(0.95) translateY(10px);
  opacity: 0;
}

/* Light theme */
@media (prefers-color-scheme: light) {
  :root:not([data-theme='dark']) .auth-dialog {
    background: #ffffff;
    border-color: rgba(0, 0, 0, 0.1);
  }

  :root:not([data-theme='dark']) .auth-title {
    @apply text-[#1e293b];
  }

  :root:not([data-theme='dark']) .auth-detail {
    background: #f8fafc;
    border-color: rgba(0, 0, 0, 0.08);
    @apply text-[#475569];
  }
}

[data-theme='dark'] .auth-dialog {
  background: #1e1e2e;
}

[data-theme='light'] .auth-dialog {
  background: #ffffff;
  border-color: rgba(0, 0, 0, 0.1);
}

[data-theme='light'] .auth-title {
  @apply text-[#1e293b];
}

[data-theme='light'] .auth-detail {
  background: #f8fafc;
  border-color: rgba(0, 0, 0, 0.08);
  @apply text-[#475569];
}
</style>
