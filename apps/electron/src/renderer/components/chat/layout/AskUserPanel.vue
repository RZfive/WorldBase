<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { computed, reactive, ref, watch } from 'vue'

export interface AskUserQuestionItem {
  id: string
  question: string
  options: string[]
}

export interface AskUserPanelRequest {
  requestId: string
  questions: AskUserQuestionItem[]
}

const props = defineProps<{
  requests: AskUserPanelRequest[]
  /** Controlled by the attention-zone accordion; undefined keeps the panel
      self-managed (standalone usage). */
  expanded?: boolean
}>()

const emit = defineEmits<{
  (e: 'submit', requestId: string, answers: Array<{ questionId: string; selectedOption: string | null; customAnswer: string | null }>): void
  (e: 'cancel', requestId: string): void
  (e: 'toggle'): void
}>()

interface DraftAnswer {
  selectedOption: string | null
  customAnswer: string
}

interface QuestionEntry {
  key: string
  requestId: string
  question: AskUserQuestionItem
}

const drafts = reactive<Record<string, DraftAnswer>>({})
const submittedRequestIds = reactive(new Set<string>())
const collapsed = ref(false)

const questionEntries = computed<QuestionEntry[]>(() => props.requests.flatMap((request) => {
  return request.questions.map(question => ({
    key: `${request.requestId}:${question.id}`,
    requestId: request.requestId,
    question
  }))
}))

// The attention-zone accordion owns expansion when wired up; follow it.
watch(
  () => props.expanded,
  (value) => {
    if (typeof value === 'boolean') collapsed.value = !value
  },
  { immediate: true }
)

watch(
  () => questionEntries.value.map(entry => entry.key),
  (keys) => {
    const liveKeys = new Set(keys)
    for (const key of Object.keys(drafts)) {
      if (!liveKeys.has(key)) delete drafts[key]
    }
    if (props.expanded === undefined) collapsed.value = false
  },
  { immediate: true }
)

watch(
  () => props.requests.map(request => request.requestId),
  (requestIds) => {
    const liveIds = new Set(requestIds)
    for (const requestId of submittedRequestIds) {
      if (!liveIds.has(requestId)) submittedRequestIds.delete(requestId)
    }
  },
  { immediate: true }
)

function ensureDraft (key: string): DraftAnswer {
  if (!drafts[key]) {
    drafts[key] = { selectedOption: null, customAnswer: '' }
  }
  return drafts[key]
}

function isAnswered (entry: QuestionEntry): boolean {
  const draft = drafts[entry.key]
  if (!draft) return false
  if (draft.customAnswer.trim().length > 0) return true
  return Boolean(draft.selectedOption)
}

const completedRequests = computed(() => props.requests.filter((request) => {
  return !submittedRequestIds.has(request.requestId) && request.questions.every((question) => isAnswered({
    key: `${request.requestId}:${question.id}`,
    requestId: request.requestId,
    question
  }))
}))

const canSubmit = computed(() => completedRequests.value.length > 0)

const answeredCount = computed(() => {
  return questionEntries.value.reduce((count, entry) => {
    const draft = drafts[entry.key]
    if (!draft) return count
    if (draft.customAnswer.trim().length > 0) return count + 1
    return count + (draft.selectedOption ? 1 : 0)
  }, 0)
})

function pickOption (key: string, option: string) {
  const draft = ensureDraft(key)
  draft.selectedOption = option
  // Picking a chip clears any half-typed custom text so the chip wins unambiguously.
  draft.customAnswer = ''
}

function onCustomInput (key: string, value: string) {
  const draft = ensureDraft(key)
  draft.customAnswer = value
  // Typing into the free-text input takes precedence over any chip selection.
  if (value.trim().length > 0) {
    draft.selectedOption = null
  }
}

function submit () {
  if (!canSubmit.value) return
  const completedRequestIds = new Set(completedRequests.value.map(request => request.requestId))
  const answersByRequest = new Map<string, Array<{
    questionId: string
    selectedOption: string | null
    customAnswer: string | null
  }>>()
  for (const entry of questionEntries.value) {
    if (!completedRequestIds.has(entry.requestId)) continue
    const draft = drafts[entry.key]
    const customAnswer = draft?.customAnswer.trim() || ''
    const answers = answersByRequest.get(entry.requestId) || []
    answers.push({
      questionId: entry.question.id,
      selectedOption: customAnswer.length > 0 ? null : (draft?.selectedOption ?? null),
      customAnswer: customAnswer.length > 0 ? customAnswer : null
    })
    answersByRequest.set(entry.requestId, answers)
  }
  for (const [requestId, answers] of answersByRequest) {
    submittedRequestIds.add(requestId)
    emit('submit', requestId, answers)
  }
}

function cancel () {
  for (const request of props.requests) {
    emit('cancel', request.requestId)
  }
}

function toggleCollapsed () {
  collapsed.value = !collapsed.value
  emit('toggle')
}
</script>

<template>
  <section class="ask-shell" :aria-label="$t('chatUi.askPendingAria')">
    <div class="ask-float" :class="{ expanded: !collapsed }">
      <Transition name="ask-expand">
        <div v-if="!collapsed" class="ask-detail">
          <div class="ask-detail-head">
            <span>{{ $t('chatUi.askNeedAnswer') }}</span>
            <span>{{ answeredCount }}/{{ questionEntries.length }}</span>
          </div>

          <div class="ask-scroll">
            <div
              v-for="(entry, qIdx) in questionEntries"
              :key="entry.key"
              class="ask-question"
            >
              <div class="ask-question-head">
                <span class="ask-question-index">{{ qIdx + 1 }}</span>
                <span class="ask-question-text">{{ entry.question.question }}</span>
              </div>

              <div class="ask-question-options">
                <UiButton variant="ghost" size="row"
                  v-for="option in entry.question.options.slice(0, 4)"
                  :key="option"
                  class="ask-option"
                  :class="{ active: drafts[entry.key]?.selectedOption === option && !(drafts[entry.key]?.customAnswer.trim().length) }"
                  type="button"
                  @click="pickOption(entry.key, option)"
                >
                  <span class="ask-option-radio" aria-hidden="true"></span>
                  <span class="ask-option-label">{{ option }}</span>
                </UiButton>
              </div>

              <div class="ask-custom-row">
                <span class="ask-custom-label">{{ $t('chatUi.askOther') }}</span>
                <UiInput as-child><input
                  :value="drafts[entry.key]?.customAnswer || ''"
                  class="ask-custom-input"
                  type="text"
                  :placeholder="$t('chatUi.askCustomPlaceholder')"
                  @input="onCustomInput(entry.key, ($event.target as HTMLInputElement).value)"
                  @keydown.enter.prevent="submit"
                /></UiInput>
              </div>
            </div>
          </div>

          <div class="ask-actions">
            <UiButton variant="secondary" size="sm" class="ask-cancel-btn" type="button" @click="cancel">{{ $t('common.cancel') }}</UiButton>
            <UiButton variant="default" size="sm"
              class="ask-submit-btn"
              type="button"
              :disabled="!canSubmit"
              @click="submit"
            >
              {{ $t('chatUi.askSubmitAnswer') }}
            </UiButton>
          </div>
        </div>
      </Transition>

      <UiButton variant="ghost" size="row"
        class="ask-strip"
        type="button"
        :aria-expanded="!collapsed"
        @click="toggleCollapsed"
      >
        <span class="ask-strip-status">{{ $t('chatUi.askNeedAnswerShort') }}</span>
        <span class="ask-strip-title">{{ questionEntries.length === 1 ? questionEntries[0].question.question : $t('chatUi.askQuestionsPending', { count: questionEntries.length }) }}</span>
        <span class="ask-strip-count">{{ answeredCount }}/{{ questionEntries.length }}</span>
        <span class="ask-toggle" :class="{ collapsed }" aria-hidden="true">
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

.ask-shell {
  --ask-panel-max-width: 560px;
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

.ask-float {
  position: static;
  width: min(
    var(--ask-panel-max-width),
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

.ask-strip {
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

.ask-strip-status {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  @apply rounded-[var(--ui-radius-sm)];
  border: 1px solid color-mix(in srgb, var(--app-accent) 36%, var(--app-border-strong));
  @apply [background:var(--app-accent-soft)] text-[#b45309] text-ui-caption;
  font-weight: 800;
  @apply whitespace-nowrap;
}

:global(:root[data-theme='dark'] .ask-strip-status) {
  @apply text-[#fbbf24];
}

.ask-strip-title {
  min-width: 0;
  @apply text-(--app-text-strong) whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis text-ui-caption font-bold;
}

.ask-strip-count {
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

.ask-toggle {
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

.ask-toggle.collapsed {
  transform: rotate(180deg);
}

.ask-detail {
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 28%, var(--app-border-strong));
  @apply rounded-md [background:var(--app-panel)];
  overflow: hidden;
}

.ask-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
  @apply text-muted-foreground text-ui-caption;
  font-weight: 800;
  letter-spacing: normal;
  @apply uppercase;
}

.ask-scroll {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: min(360px, 50vh);
  overflow-y: auto;
  padding-right: 4px;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.ask-question {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid var(--app-border);
  @apply [background:var(--app-panel-muted)];
}

.ask-question-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.ask-question-index {
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  @apply rounded-[999px]; corner-shape: round;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply text-ui-caption;
  font-weight: 800;
  @apply text-[#b45309] [background:var(--app-accent-soft)];
  border: 1px solid color-mix(in srgb, var(--app-accent) 28%, var(--app-border-strong));
}

:global(:root[data-theme='dark'] .ask-question-index) {
  @apply text-[#fbbf24];
}

.ask-question-text {
  flex: 1;
  @apply text-ui-caption font-semibold text-(--app-text-strong);
  line-height: 1.5;
}

.ask-question-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ask-option {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 12px;
  @apply cursor-pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.ask-option.active {
  @apply text-(--app-text-strong);
}

.ask-option-radio {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  @apply rounded-[50%]; corner-shape: round;
  border: 2px solid var(--app-border-strong);
  @apply [background:var(--app-panel)];
  position: relative;
  transition: border-color 0.15s ease, background 0.15s ease;
}

.ask-option:hover .ask-option-radio {
  border-color: color-mix(in srgb, var(--app-accent) 48%, var(--app-border-strong));
}

.ask-option.active .ask-option-radio {
  border-color: var(--app-accent);
  @apply [background:var(--app-accent)];
  box-shadow: none;
}

.ask-option-label {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.ask-custom-row {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 2px;
}

.ask-custom-label {
  flex-shrink: 0;
  @apply text-ui-caption font-bold text-muted-foreground;
  letter-spacing: normal;
}

.ask-custom-input {
  flex: 1;
  min-width: 0;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.ask-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--app-border);
}

.ask-cancel-btn,
.ask-submit-btn {
  @apply cursor-pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.ask-cancel-btn:hover {
  @apply text-(--app-danger);
}

.ask-submit-btn:disabled {
  opacity: 0.5;
  @apply cursor-not-allowed;
}

.ask-expand-enter-active,
.ask-expand-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
  transform-origin: bottom center;
}

.ask-expand-enter-from,
.ask-expand-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.98);
}

@media (max-width: 860px) {
  .ask-strip {
    grid-template-columns: auto minmax(0, 1fr) auto auto;
  }
}
</style>
