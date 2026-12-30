<script setup lang="ts">
import { DEFAULT_AI_EXECUTION_PREFERENCES } from '../../../shared/ai-execution-preferences.js'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import VirtualJsonTree from './VirtualJsonTree.vue'
import { loadAIExecutionPreferences, persistAIExecutionPreferences } from '../../utils/ai-execution-preferences'

const FEEDBACK_DISPLAY_DURATION_MS = 1800
const { t, locale } = useI18n()
const loading = ref(false)
const deleting = ref(false)
const savingPreferences = ref(false)
const feedback = ref('')
const executionPreferences = ref<AIExecutionPreferences>(DEFAULT_AI_EXECUTION_PREFERENCES)
const conversations = ref<AILogConversationSummary[]>([])
const activeConversationId = ref<string | null>(null)
const activeConversation = ref<AILogConversation | null>(null)

const activeSessions = computed(() => {
  if (!activeConversation.value) return []
  return [...activeConversation.value.sessions].sort((left, right) => right.startedAt.localeCompare(left.startedAt))
})

function formatTime (value?: string): string {
  if (!value) return '—'
  try {
    return new Date(value).toLocaleString(locale.value)
  } catch {
    return value
  }
}

function setFeedback (message: string) {
  feedback.value = message
  window.setTimeout(() => {
    if (feedback.value === message) {
      feedback.value = ''
    }
  }, FEEDBACK_DISPLAY_DURATION_MS)
}

async function loadPreferences () {
  try {
    executionPreferences.value = await loadAIExecutionPreferences()
  } catch {
    executionPreferences.value = DEFAULT_AI_EXECUTION_PREFERENCES
  }
}

async function savePreferences (enableAiLogging: boolean) {
  if (savingPreferences.value) return

  const previousValue = executionPreferences.value.enableAiLogging
  executionPreferences.value = {
    ...executionPreferences.value,
    enableAiLogging
  }

  savingPreferences.value = true
  feedback.value = ''

  try {
    await persistAIExecutionPreferences(executionPreferences.value)
    setFeedback(enableAiLogging ? t('settings.logCenter.enabledFeedback') : t('settings.logCenter.disabledFeedback'))
  } catch (error) {
    executionPreferences.value = {
      ...executionPreferences.value,
      enableAiLogging: previousValue
    }
    setFeedback(t('common.saveFailed', { message: (error as Error).message }))
  } finally {
    savingPreferences.value = false
  }
}

async function loadConversations () {
  if (!window.electronAPI?.listAILogConversations) return
  loading.value = true
  try {
    conversations.value = await window.electronAPI.listAILogConversations()
    if (!activeConversationId.value && conversations.value.length > 0) {
      activeConversationId.value = conversations.value[0].id
    }
    if (activeConversationId.value) {
      await loadConversation(activeConversationId.value)
    } else {
      activeConversation.value = null
    }
  } finally {
    loading.value = false
  }
}

async function loadConversation (conversationId: string) {
  activeConversationId.value = conversationId
  if (!window.electronAPI?.getAILogConversation) return
  activeConversation.value = await window.electronAPI.getAILogConversation(conversationId)
}

async function deleteConversationLog () {
  if (!activeConversationId.value || !window.electronAPI?.deleteAILogConversation || deleting.value) return
  deleting.value = true
  feedback.value = ''
  try {
    await window.electronAPI.deleteAILogConversation(activeConversationId.value)
    feedback.value = t('settings.logCenter.deleteSuccess')
    activeConversationId.value = null
    activeConversation.value = null
    await loadConversations()
  } catch (error) {
    feedback.value = t('settings.logCenter.deleteFailed', { message: (error as Error).message })
  } finally {
    deleting.value = false
  }
}

// Saving the logging toggle writes the whole execution preference object.
// Keep the other fields fresh when an agent changes them in the background.
let stopAppPreferencesWatcher: (() => void) | undefined
onMounted(async () => {
  stopAppPreferencesWatcher = window.electronAPI?.onAppPreferencesChanged?.(loadPreferences)
  await loadPreferences()
  await loadConversations()
})
onUnmounted(() => stopAppPreferencesWatcher?.())
</script>

<template>
  <div class="lc-root">
    <aside class="lc-sidebar">
      <div class="lc-sidebar-header">
        <div>
          <h3 class="lc-title">{{ $t('settings.logCenter.title') }}</h3>
          <p class="lc-desc">{{ $t('settings.logCenter.description') }}</p>
        </div>
        <UiButton variant="secondary" size="sm" class="lc-refresh" :disabled="loading" @click="loadConversations">
          {{ $t('settings.logCenter.refresh') }}
        </UiButton>
      </div>

      <div class="lc-status" :class="{ disabled: !executionPreferences.enableAiLogging }">
        <div class="lc-status-header">
          <div class="lc-status-copy">
            <strong>{{ executionPreferences.enableAiLogging ? $t('settings.logCenter.loggingEnabled') : $t('settings.logCenter.loggingDisabled') }}</strong>
            <span>{{ executionPreferences.enableAiLogging ? $t('settings.logCenter.loggingEnabledDesc') : $t('settings.logCenter.loggingDisabledDesc') }}</span>
          </div>
          <UiCheckbox as-child><input
            type="checkbox"
            class="lc-toggle-input"
            :checked="executionPreferences.enableAiLogging"
            :disabled="savingPreferences"
            @change="savePreferences(($event.target as HTMLInputElement).checked)"
          ></UiCheckbox>
        </div>
        <span class="lc-status-tip">{{ $t('settings.logCenter.statusTip') }}</span>
      </div>

      <p v-if="feedback" class="lc-feedback">{{ feedback }}</p>

      <UiButton variant="ghost" size="row"
        v-for="conversation in conversations"
        :key="conversation.id"
        :class="['lc-item', { active: conversation.id === activeConversationId }]"
        @click="loadConversation(conversation.id)"
      >
        <div class="lc-item-title-row">
          <span class="lc-item-title">{{ conversation.title }}</span>
          <span class="lc-item-status" :data-status="conversation.lastStatus || 'completed'">{{ conversation.lastStatus || 'completed' }}</span>
        </div>
        <div class="lc-item-meta">
          <span>{{ formatTime(conversation.updatedAt) }}</span>
          <span>{{ $t('settings.logCenter.sessionCount', { count: conversation.sessionCount }) }}</span>
          <span>{{ $t('settings.logCenter.errorCount', { count: conversation.errorCount }) }}</span>
        </div>
      </UiButton>
    </aside>

    <section class="lc-detail">
      <template v-if="activeConversation">
        <header class="lc-detail-header">
          <div>
            <h3 class="lc-detail-title">{{ activeConversation.title }}</h3>
            <p class="lc-detail-meta">
              {{ $t('settings.logCenter.detailMeta', { createdAt: formatTime(activeConversation.createdAt), updatedAt: formatTime(activeConversation.updatedAt) }) }}
            </p>
          </div>
          <UiButton variant="secondary" size="sm" class="lc-delete" :disabled="deleting" @click="deleteConversationLog">
            {{ $t('settings.logCenter.deleteLog') }}
          </UiButton>
        </header>

        <div class="lc-session-list">
          <article v-for="session in activeSessions" :key="session.id" class="lc-session-card">
            <div class="lc-session-header">
              <div>
                <div class="lc-session-title">{{ $t('settings.logCenter.sessionTitle', { id: session.id }) }}</div>
                <div class="lc-session-meta">
                  <span>{{ $t('settings.logCenter.sessionStatus', { status: session.status }) }}</span>
                  <span>{{ $t('settings.logCenter.sessionStarted', { time: formatTime(session.startedAt) }) }}</span>
                  <span>{{ $t('settings.logCenter.sessionFinished', { time: formatTime(session.finishedAt) }) }}</span>
                </div>
              </div>
              <div class="lc-session-tags">
                <span v-if="session.providerId" class="lc-tag">Provider: {{ session.providerId }}</span>
                <span v-if="session.modelId" class="lc-tag">Model: {{ session.modelId }}</span>
                <span v-if="session.authMode" class="lc-tag">Auth: {{ session.authMode }}</span>
                <span v-if="session.targetProjectId" class="lc-tag">Project: {{ session.targetProjectId }}</span>
              </div>
            </div>

            <details open class="lc-section">
              <summary>{{ $t('settings.logCenter.uploadedMessages', { count: session.uploadedMessages.length }) }}</summary>
              <div class="lc-section-body">
                <VirtualJsonTree :value="session.uploadedMessages" :max-height="360" />
              </div>
            </details>

            <details class="lc-section">
              <summary>{{ $t('settings.logCenter.providerCalls', { count: session.providerCalls.length }) }}</summary>
              <div class="lc-section-body">
                <VirtualJsonTree :value="session.providerCalls" :max-height="360" />
              </div>
            </details>

            <details class="lc-section">
              <summary>{{ $t('settings.logCenter.toolExecutions', { count: session.toolExecutions.length }) }}</summary>
              <div class="lc-section-body">
                <VirtualJsonTree :value="session.toolExecutions" :max-height="360" />
              </div>
            </details>

            <details class="lc-section" :open="session.errors.length > 0">
              <summary>{{ $t('settings.logCenter.errors', { count: session.errors.length }) }}</summary>
              <div class="lc-section-body">
                <VirtualJsonTree :value="session.errors" :max-height="300" />
              </div>
            </details>

            <details v-if="session.finalAssistantMessage" class="lc-section">
              <summary>{{ $t('settings.logCenter.finalReply') }}</summary>
              <div class="lc-section-body">
                <VirtualJsonTree :value="session.finalAssistantMessage" :max-height="280" />
              </div>
            </details>
          </article>
        </div>
      </template>

      <div v-else class="lc-detail-empty">
        {{ $t(loading ? 'common.loading' : conversations.length ? 'settings.logCenter.detailEmpty' : 'settings.logCenter.empty') }}
      </div>
    </section>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.lc-root {
  display: flex;
  height: 100%;
  @apply text-foreground;
}

.lc-sidebar {
  width: clamp(248px, 32%, 320px);
  flex-shrink: 0;
  border-right: 1px solid var(--app-border);
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
}

.lc-sidebar-header,
.lc-detail-header,
.lc-session-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.lc-title {
  margin: 0;
  @apply text-ui-title font-semibold text-(--app-text-strong);
}

.lc-detail-title {
  margin: 0;
  @apply text-ui-section text-(--app-text-strong);
}

.lc-desc,
.lc-detail-meta,
.lc-item-meta,
.lc-session-meta {
  margin: 4px 0 0;
  @apply text-ui-caption text-muted-foreground;
  line-height: 1.5;
}

.lc-refresh,
.lc-delete {
  @apply cursor-pointer;
}

.lc-status {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  @apply rounded-md [background:var(--app-accent-soft)] text-ui-accent text-ui-caption;
}

.lc-status-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.lc-status-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.lc-status.disabled {
  @apply [background:var(--app-panel-subtle)] text-muted-foreground;
}

.lc-toggle-input {
  flex-shrink: 0;
}

.lc-status-tip {
  @apply text-inherit;
  opacity: 0.82;
}

.lc-feedback {
  margin: 0;
  @apply text-ui-caption text-ui-accent;
}

.lc-detail-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  @apply text-muted-foreground text-ui-caption;
  min-height: 120px;
}

.lc-item {
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  width: 100%;
  padding: 12px;
  overflow-wrap: anywhere;
  @apply cursor-pointer;
}

.lc-item-title-row,
.lc-item-meta,
.lc-session-meta,
.lc-session-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.lc-item-title,
.lc-session-title {
  @apply font-semibold text-(--app-text-strong);
}

.lc-item-status {
  @apply text-ui-caption uppercase text-muted-foreground;
}

.lc-item-status[data-status='failed'] {
  @apply text-[#d9534f];
}

.lc-item-status[data-status='completed'] {
  @apply text-[#2f855a];
}

.lc-item-status[data-status='running'] {
  @apply text-ui-accent;
}

.lc-detail {
  flex: 1;
  width: 100%;
  max-width: 1028px;
  margin-inline: auto;
  min-width: 0;
  padding: 20px 24px;
  overflow-y: auto;
  overflow-wrap: anywhere;
}

.lc-session-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin-top: 16px;
}

.lc-session-card {
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-card)] [background:var(--app-panel-subtle)];
  padding: 16px;
}

.lc-session-tags {
  justify-content: flex-end;
}

.lc-tag {
  padding: 4px 8px;
  @apply rounded-[999px] [background:var(--app-main-surface)] text-ui-caption text-muted-foreground; corner-shape: round;
}

.lc-section {
  margin-top: 12px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-main-surface)];
  overflow: hidden;
}

.lc-section summary {
  @apply cursor-pointer;
  padding: 10px 12px;
  @apply text-ui-caption font-semibold text-(--app-text-soft);
}

.lc-section-body {
  padding: 0 12px 12px;
}

@container settings-content (max-width: 840px) {
  .lc-session-header {
    flex-direction: column;
  }

  .lc-session-tags {
    justify-content: flex-start;
  }

  .lc-detail,
  .lc-sidebar {
    padding-inline: 16px;
  }
}

@container settings-content (max-width: 600px) {
  .lc-root {
    flex-direction: column;
  }

  .lc-sidebar {
    width: 100%;
    max-height: 40%;
    border-right: none;
    border-bottom: 1px solid var(--app-border);
  }
}
</style>
