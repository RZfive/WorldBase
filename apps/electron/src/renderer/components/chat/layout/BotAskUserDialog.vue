<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiPageTeleport from '../../ui/PageTeleport.vue'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import { sharedChatPanelState } from '../panel/shared-state'
import type { BotAskUserAnswer, BotAskUserPendingRequest } from '../../../../shared/bot-ask-user-types'

interface BotAskUserApi {
  listBotAskUserRequests?: () => Promise<BotAskUserPendingRequest[]>
  answerBotAskUserRequest?: (requestId: string, answers: BotAskUserAnswer[]) => Promise<{ ok: boolean; error?: string } | void>
  onBotAskUserRequest?: (callback: (request: BotAskUserPendingRequest) => void) => (() => void) | void
  onBotAskUserRequestsChanged?: (callback: (requests: BotAskUserPendingRequest[]) => void) => (() => void) | void
  onBotAskUserCancelled?: (callback: (payload: { requestId: string }) => void) => (() => void) | void
}

interface DraftAnswer {
  selectedOption: string | null
  customAnswer: string
}

const { t } = useI18n()
const requests = sharedChatPanelState.botAskUserRequests
const drafts = reactive<Record<string, DraftAnswer>>({})
const submitting = ref(false)
const pausing = ref(false)
const busy = computed(() => submitting.value || pausing.value)
const error = ref('')
const dialogRef = ref<HTMLElement | null>(null)

let cleanupRequest: (() => void) | null = null
let cleanupChanged: (() => void) | null = null
let cleanupCancelled: (() => void) | null = null
let alive = true
let removedWhileLoading: Set<string> | null = null

const current = computed<BotAskUserPendingRequest | null>(() => requests.value[0] || null)

watch(() => current.value?.requestId, async requestId => {
  // A cancellation event can advance the queue before the IPC settles.
  submitting.value = pausing.value = false
  error.value = ''
  if (!requestId) return
  await nextTick()
  if (current.value?.requestId !== requestId) return
  const first = dialogRef.value?.querySelector<HTMLElement>(
    'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])'
  )
  first?.focus()
}, { flush: 'sync' })

const canSubmit = computed(() => {
  const request = current.value
  if (!request || busy.value) return false
  return request.questions.every(question => {
    const draft = drafts[draftKey(request.requestId, question.id)]
    return Boolean(draft?.selectedOption) || Boolean(draft?.customAnswer.trim())
  })
})

function botApi (): BotAskUserApi | undefined {
  return window.electronAPI as unknown as BotAskUserApi | undefined
}

function draftKey (requestId: string, questionId: string): string {
  return `${requestId}:${questionId}`
}

function ensureDraft (requestId: string, questionId: string): DraftAnswer {
  const key = draftKey(requestId, questionId)
  if (!drafts[key]) drafts[key] = { selectedOption: null, customAnswer: '' }
  return drafts[key]
}

function selectedOption (requestId: string, questionId: string): string | null {
  return drafts[draftKey(requestId, questionId)]?.selectedOption ?? null
}

function customAnswer (requestId: string, questionId: string): string {
  return drafts[draftKey(requestId, questionId)]?.customAnswer ?? ''
}

function pickOption (requestId: string, questionId: string, option: string): void {
  if (busy.value) return
  const draft = ensureDraft(requestId, questionId)
  draft.selectedOption = option
  draft.customAnswer = ''
}

function updateCustom (requestId: string, questionId: string, value: string): void {
  if (busy.value) return
  const draft = ensureDraft(requestId, questionId)
  draft.customAnswer = value
  if (value.trim().length > 0) draft.selectedOption = null
}

function isRequest (value: unknown): value is BotAskUserPendingRequest {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<BotAskUserPendingRequest>
  return typeof candidate.requestId === 'string' && candidate.requestId.length > 0 && Array.isArray(candidate.questions)
}

function enqueue (request: BotAskUserPendingRequest): void {
  if (!isRequest(request)) return
  const normalized: BotAskUserPendingRequest = {
    requestId: request.requestId,
    goalId: typeof request.goalId === 'string' ? request.goalId : '',
    goalTitle: typeof request.goalTitle === 'string' ? request.goalTitle : '',
    questions: request.questions
      .filter(question => question && typeof question.id === 'string' && typeof question.question === 'string')
      .map(question => ({
        id: question.id,
        question: question.question,
        options: Array.isArray(question.options) ? question.options.filter(option => typeof option === 'string') : []
      })),
    createdAt: typeof request.createdAt === 'string' ? request.createdAt : ''
  }
  const index = requests.value.findIndex(item => item.requestId === normalized.requestId)
  if (index >= 0) {
    const next = [...requests.value]
    next[index] = normalized
    requests.value = next
  } else {
    requests.value = [...requests.value, normalized]
  }
}

function removeRequest (requestId: string): void {
  if (typeof requestId !== 'string' || !requestId) return
  removedWhileLoading?.add(requestId)
  requests.value = requests.value.filter(item => item.requestId !== requestId)
  const prefix = `${requestId}:`
  for (const key of Object.keys(drafts)) {
    if (key.startsWith(prefix)) delete drafts[key]
  }
}

async function load (): Promise<void> {
  const api = botApi()
  if (typeof api?.listBotAskUserRequests !== 'function') return
  removedWhileLoading = new Set()
  try {
    const pending = await api.listBotAskUserRequests()
    if (!alive || !removedWhileLoading || !Array.isArray(pending)) return
    for (const request of pending) {
      if (isRequest(request) && !removedWhileLoading.has(request.requestId)) enqueue(request)
    }
  } catch {
    // The initial listing is best effort; live events still surface requests.
  } finally {
    removedWhileLoading = null
  }
}

onMounted(() => {
  const api = botApi()
  if (typeof api?.onBotAskUserRequestsChanged === 'function') {
    try {
      const cleanup = api.onBotAskUserRequestsChanged(pending => {
        if (!alive || !Array.isArray(pending)) return
        // Answers from other windows don't send a cancellation. The new
        // snapshot also supersedes any in-flight initial list request.
        removedWhileLoading = null
        const ids = new Set(pending.filter(isRequest).map(request => request.requestId))
        for (const request of requests.value) {
          if (!ids.has(request.requestId)) removeRequest(request.requestId)
        }
        for (const request of pending) enqueue(request)
      })
      if (typeof cleanup === 'function') cleanupChanged = cleanup
    } catch { /* ignore */ }
  }
  if (!cleanupChanged && typeof api?.onBotAskUserRequest === 'function') {
    try {
      const cleanup = api.onBotAskUserRequest(request => enqueue(request))
      if (typeof cleanup === 'function') cleanupRequest = cleanup
    } catch { /* ignore */ }
  }
  if (!cleanupChanged && typeof api?.onBotAskUserCancelled === 'function') {
    try {
      const cleanup = api.onBotAskUserCancelled(payload => {
        if (payload && typeof payload.requestId === 'string') removeRequest(payload.requestId)
      })
      if (typeof cleanup === 'function') cleanupCancelled = cleanup
    } catch { /* ignore */ }
  }
  void load()
})

onBeforeUnmount(() => {
  alive = false
  requests.value = []
  const requestCleanup = cleanupRequest
  const cancelledCleanup = cleanupCancelled
  const changedCleanup = cleanupChanged
  cleanupRequest = null
  cleanupCancelled = null
  cleanupChanged = null
  if (typeof changedCleanup === 'function') {
    try { changedCleanup() } catch { /* ignore */ }
  }
  if (typeof requestCleanup === 'function') {
    try { requestCleanup() } catch { /* ignore */ }
  }
  if (typeof cancelledCleanup === 'function') {
    try { cancelledCleanup() } catch { /* ignore */ }
  }
})

async function pause (requestId: string): Promise<void> {
  const request = current.value
  if (!request?.goalId || request.requestId !== requestId || busy.value) return
  pausing.value = true
  error.value = ''
  try {
    if (!window.electronAPI?.setLongTermGoalStatus) throw new Error(t('chatUi.bot.stopUnavailable'))
    await window.electronAPI.setLongTermGoalStatus(request.goalId, 'paused')
    if (alive && current.value?.requestId === requestId) removeRequest(requestId)
  } catch (cause) {
    if (alive && current.value?.requestId === requestId) {
      error.value = t('chatUi.bot.askUserPauseFailed', { error: cause instanceof Error ? cause.message : String(cause) })
    }
  } finally {
    if (alive && current.value?.requestId === requestId) pausing.value = false
  }
}

async function submit (): Promise<void> {
  const request = current.value
  if (!request || submitting.value || !canSubmit.value) return
  const api = botApi()
  if (typeof api?.answerBotAskUserRequest !== 'function') {
    error.value = t('chatUi.bot.askUserUnavailable')
    return
  }
  const answers: BotAskUserAnswer[] = request.questions.map(question => {
    const draft = drafts[draftKey(request.requestId, question.id)]
    const custom = draft?.customAnswer.trim() || ''
    return {
      questionId: question.id,
      selectedOption: custom ? null : (draft?.selectedOption || null),
      customAnswer: custom || null
    }
  })
  submitting.value = true
  error.value = ''
  try {
    const result = await api.answerBotAskUserRequest(request.requestId, answers)
    if (!alive || current.value?.requestId !== request.requestId) return
    if (result && typeof result === 'object' && result.ok === false) {
      error.value = t('chatUi.bot.askUserSubmitFailed', { error: result.error || '' })
      return
    }
    removeRequest(request.requestId)
  } catch (cause) {
    if (!alive || current.value?.requestId !== request.requestId) return
    error.value = t('chatUi.bot.askUserSubmitFailed', { error: cause instanceof Error ? cause.message : String(cause) })
  } finally {
    if (alive && current.value?.requestId === request.requestId) submitting.value = false
  }
}
</script>

<template>
  <UiPageTeleport v-if="current">
    <div class="bot-ask-backdrop">
      <section :key="current.requestId" ref="dialogRef" class="bot-ask-dialog" role="dialog" aria-modal="true" :aria-label="t('chatUi.bot.askUserTitle')">
        <header>
          <div class="ask-head">
            <span class="ask-mark" aria-hidden="true"><UiIcon name="bot" /></span>
            <div class="ask-title">
              <h2>{{ t('chatUi.bot.askUserTitle') }}</h2>
              <p v-if="current.goalTitle">{{ t('chatUi.bot.askUserGoal', { title: current.goalTitle }) }}</p>
            </div>
          </div>
          <small v-if="requests.length > 1" class="queue" role="status">{{ t('chatUi.bot.askUserQueue', { count: requests.length - 1 }) }}</small>
        </header>
        <div class="ask-body">
          <div v-for="(question, index) in current.questions" :key="question.id" class="ask-question">
            <div class="question-head">
              <span v-if="current.questions.length > 1" class="question-index">{{ index + 1 }}</span>
              <strong>{{ question.question }}</strong>
            </div>
            <div v-if="question.options.length" class="options">
              <UiButton v-for="option in question.options" :key="option" type="button" variant="ghost" size="row"
                class="option" :class="{ active: selectedOption(current.requestId, question.id) === option }"
                :aria-pressed="selectedOption(current.requestId, question.id) === option" :disabled="busy"
                @click="pickOption(current.requestId, question.id, option)">
                <span class="radio" aria-hidden="true"></span><span class="option-label">{{ option }}</span>
              </UiButton>
            </div>
            <label class="custom">
              <small>{{ t('chatUi.bot.askUserCustom') }}</small>
              <UiInput as-child>
                <input type="text" :value="customAnswer(current.requestId, question.id)" :disabled="busy"
                  :placeholder="t('chatUi.bot.askUserCustomPlaceholder')"
                  @input="updateCustom(current.requestId, question.id, ($event.target as HTMLInputElement).value)"
                  @keydown.enter.prevent="!$event.isComposing && submit()" />
              </UiInput>
            </label>
          </div>
        </div>
        <footer>
          <small v-if="error" role="alert">{{ error }}</small>
          <UiButton v-if="current.goalId" type="button" variant="outline" size="sm" data-bot-pause :disabled="busy"
            @click="$event.detail <= 1 && pause(current.requestId)">
            <UiIcon name="pause" />{{ t('chatUi.bot.askUserPause') }}
          </UiButton>
          <UiButton type="button" variant="default" size="sm" :disabled="!canSubmit" @click="submit">
            {{ t(submitting ? 'chatUi.bot.askUserSubmitting' : 'chatUi.bot.askUserSubmit') }}
          </UiButton>
        </footer>
      </section>
    </div>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.bot-ask-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgb(0 0 0 / 42%);
}
.bot-ask-dialog {
  width: min(560px, 100%);
  max-height: min(720px, 86vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--ui-radius-dialog);
  background: var(--ui-floating);
  box-shadow: var(--ui-shadow-floating);
  color: var(--ui-ink);
  @apply text-ui-body;
}
.bot-ask-dialog > header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 54px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--app-border);
}
.ask-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.ask-mark {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  flex: none;
  font-size: 18px;
  border-radius: 10px;
  color: var(--app-accent-strong);
  background: var(--app-accent-soft);
}
.ask-title { min-width: 0; }
.ask-title h2 { margin: 0; @apply text-ui-body; font-weight: 600; }
.ask-title p { margin: 2px 0 0; @apply text-ui-caption text-muted-foreground; overflow-wrap: anywhere; }
.queue { flex: none; @apply text-ui-caption text-muted-foreground; white-space: nowrap; }
.ask-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 14px 16px 6px;
  display: grid;
  gap: 14px;
  align-content: start;
}
.ask-question { display: grid; gap: 8px; min-width: 0; }
.ask-question + .ask-question { padding-top: 14px; border-top: 1px solid var(--app-border); }
.question-head { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.question-head strong { min-width: 0; overflow-wrap: anywhere; @apply text-ui-body; font-weight: 600; color: var(--app-text-strong); line-height: 1.5; }
.question-index {
  flex: none;
  min-width: 20px;
  text-align: center;
  border-radius: var(--ui-radius-sm);
  background: var(--app-accent-soft);
  @apply text-ui-caption text-ui-accent font-semibold;
}
.options { display: grid; gap: 2px; }
.option { width: 100%; padding: 7px 10px; gap: 9px; height: auto; @apply text-foreground; }
.option.active { background: color-mix(in srgb, var(--ui-accent-ink) 12%, transparent); @apply text-ui-accent; }
.radio {
  width: 14px;
  height: 14px;
  flex: none;
  border-radius: 50%;
  border: 1.5px solid var(--ui-check-border);
}
.option.active .radio { border: 4px solid var(--ui-accent-ink); }
.option-label { min-width: 0; overflow-wrap: anywhere; text-align: left; white-space: normal; }
.custom { display: grid; gap: 4px; min-width: 0; }
.custom small { @apply text-ui-caption text-muted-foreground; }
.bot-ask-dialog > footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  flex-shrink: 0;
  padding: 10px 16px 12px;
  border-top: 1px solid var(--app-border);
  background: var(--ui-composer);
}
.bot-ask-dialog > footer small { flex: 1; min-width: 0; overflow-wrap: anywhere; @apply text-ui-caption; color: var(--app-danger); }
@media (max-width: 680px) {
  .bot-ask-backdrop { padding: 12px; }
  .bot-ask-dialog { max-height: calc(100dvh - 24px); }
}
</style>
