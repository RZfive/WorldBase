<script setup lang="ts">
import { ChevronUp, MessageCircleQuestion } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { computed, reactive, ref, useId, watch } from 'vue'

export interface AskUserQuestionItem {
  id: string
  question: string
  options: string[]
}

export interface AskUserPanelRequest {
  requestId: string
  questions: AskUserQuestionItem[]
}

const props = withDefaults(defineProps<{
  requests: AskUserPanelRequest[]
  /** Controlled by the attention-zone accordion; undefined keeps the panel
      self-managed (standalone usage). */
  expanded?: boolean
}>(), { expanded: undefined })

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
const detailId = useId()
const localExpanded = ref(true)
const collapsed = computed(() => !(props.expanded ?? localExpanded.value))

const questionEntries = computed<QuestionEntry[]>(() => props.requests.flatMap((request) => {
  return request.questions.map(question => ({
    key: `${request.requestId}:${question.id}`,
    requestId: request.requestId,
    question
  }))
}))

watch(
  () => questionEntries.value.map(entry => entry.key),
  (keys) => {
    const liveKeys = new Set(keys)
    for (const key of Object.keys(drafts)) {
      if (!liveKeys.has(key)) delete drafts[key]
    }
    if (props.expanded === undefined) localExpanded.value = true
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
  if (props.expanded === undefined) localExpanded.value = collapsed.value
  emit('toggle')
}
</script>

<template>
  <section class="ask-shell" :aria-label="$t('chatUi.askPendingAria')">
    <UiButton variant="ghost" size="row"
      class="task-strip ask-strip"
      :aria-label="$t('chatUi.askQuestionsPending', { count: questionEntries.length })"
      :title="$t('chatUi.askPendingAria')"
      type="button"
      :aria-expanded="!collapsed"
      :aria-controls="collapsed ? undefined : detailId"
      @click="toggleCollapsed"
    >
      <MessageCircleQuestion class="ask-icon size-4" aria-hidden="true" />
      <span class="strip-title ask-strip-title">
        {{ collapsed && questionEntries.length === 1 ? questionEntries[0].question.question : $t('chatUi.askNeedAnswer') }}
      </span>
      <span v-if="questionEntries.length > 1" class="ask-strip-count">{{ answeredCount }}/{{ questionEntries.length }}</span>
      <ChevronUp class="strip-chevron size-4" aria-hidden="true" />
    </UiButton>

    <Transition name="task-expand" @before-leave="element => element.setAttribute('inert', '')">
      <div v-if="!collapsed" :id="detailId" class="task-detail ask-detail">
        <div class="ask-scroll">
          <div
            v-for="(entry, qIdx) in questionEntries"
            :key="entry.key"
            class="ask-question"
          >
            <div class="ask-question-head">
              <span v-if="questionEntries.length > 1" class="ask-question-index">{{ qIdx + 1 }}</span>
              <span class="ask-question-text">{{ entry.question.question }}</span>
            </div>

            <div class="ask-question-options">
              <UiButton variant="ghost" size="row"
                v-for="option in entry.question.options.slice(0, 4)"
                :key="option"
                class="ask-option"
                :aria-pressed="drafts[entry.key]?.selectedOption === option"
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
                :aria-label="$t('chatUi.askCustomPlaceholder')"
                type="text"
                :placeholder="$t('chatUi.askCustomPlaceholder')"
                @input="onCustomInput(entry.key, ($event.target as HTMLInputElement).value)"
                @keydown.enter.prevent="!$event.isComposing && submit()"
              /></UiInput>
            </div>
          </div>
        </div>

        <div class="ask-actions" :class="{ divided: questionEntries.length > 1 }">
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
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.ask-shell { display: contents; }
.ask-icon { color: var(--ui-accent-ink); }

.ask-scroll {
  max-height: min(360px, 44vh);
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 14px 16px 4px;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.ask-question + .ask-question {
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--separator);
}

.ask-question-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 8px;
}

.ask-question-index {
  flex: none;
  min-width: 20px;
  text-align: center;
  border-radius: var(--ui-radius-sm);
  background: var(--app-accent-soft);
  @apply text-ui-caption text-ui-accent font-semibold;
}

.ask-question-text {
  min-width: 0;
  overflow-wrap: anywhere;
  @apply text-ui-body font-semibold text-(--app-text-strong);
  line-height: 1.5;
}

.ask-question-options {
  display: grid;
  gap: 2px;
}

.ask-option {
  width: 100%;
  padding: 7px 10px;
  gap: 9px;
  @apply text-foreground;
}

.ask-option.active {
  background: color-mix(in srgb, var(--ui-accent-ink) 12%, transparent);
  @apply text-ui-accent;
}

.ask-option-radio {
  width: 14px;
  height: 14px;
  flex: none;
  border-radius: 50%;
  corner-shape: round;
  border: 1.5px solid var(--ui-check-border);
}

.ask-option:hover .ask-option-radio {
  border-color: var(--ui-accent-ink);
}

.ask-option.active .ask-option-radio {
  border: 4px solid var(--ui-accent-ink);
}

.ask-option-label {
  min-width: 0;
  overflow-wrap: anywhere;
}

.ask-custom-row {
  display: flex;
  gap: 10px;
  align-items: center;
  margin: 7px 0 2px;
}

.ask-custom-label {
  flex-shrink: 0;
  @apply text-ui-caption text-muted-foreground;
}

.ask-custom-input {
  flex: 1;
  min-width: 0;
}

.ask-actions {
  display: flex;
  flex-shrink: 0;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px 12px;
  background: var(--ui-composer);
}

.ask-actions.divided { border-top: 1px solid var(--separator); }

@container task (max-width: 380px) {
  .ask-scroll { padding-inline: 12px; }
  .ask-actions { padding-inline: 12px; }
}
</style>
