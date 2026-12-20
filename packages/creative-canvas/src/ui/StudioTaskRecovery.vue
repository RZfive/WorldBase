<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, LoaderCircle, RotateCw, Settings2, Sparkles, WandSparkles } from '@lucide/vue'
import { useCanvasHost } from '../host-ui'
import { diagnosisAdvice, diagnosisRequest, failureCause, failureHelp, repairDescription, safeFailureDetail, type RecoveryKind } from '../generation-recovery'
import { useCanvasAssistantTask } from './use-canvas-assistant'
import { recoveryKey } from './studio-recovery'

const props = defineProps<{ kind: RecoveryKind; jobId?: string; providerId?: string; error?: string; inAssistant?: boolean; disabled?: boolean }>()
const recovery = inject(recoveryKey)!
const { services, ui: { UiButton, UiCollapsible, UiCollapsibleTrigger, UiCollapsibleContent } } = useCanvasHost()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const task = computed(() => props.jobId ? recovery.lookup(props.kind, props.jobId) : undefined)
// Configuration checks can fail before the provider even allocates a job.
const diagnosis = computed(() => task.value ?? (props.error ? { kind: props.kind, error: props.error } : undefined))
const providerId = computed(() => task.value?.kind === 'image' ? task.value.request.providerId : task.value?.providerId ?? props.providerId)
const detail = computed(() => safeFailureDetail(task.value?.error || props.error))
const cause = computed(() => failureCause(task.value?.error || props.error))
const settings = computed(() => ['credentials', 'permission', 'model'].includes(cause.value))
const fix = computed(() => task.value && repairDescription(task.value, zh.value))
const canRetry = computed(() => {
  const item = task.value
  if (!item || cause.value === 'policy') return false
  if (item.kind === 'audio') return item.canRetry && !!services.retryCreativeCanvasAudio
  return item.kind === 'image' ? !!services.generateStudioImage : !!services.retryCreativeCanvasVideo
})
const model = computed(() => recovery.languageModel())
const busy = computed(() => props.disabled || !!(props.jobId && recovery.pending(props.kind, props.jobId)))
const thinking = ref(false)
const advice = ref('')
const canAnalyze = computed(() => !!(model.value && services.requestCanvasText && diagnosis.value && !advice.value))
const problem = ref('')
const reviewing = ref(false)
const analysisTitle = () => say('生成失败分析', 'Generation diagnosis')
const { target, record, focus } = useCanvasAssistantTask({
  title: analysisTitle, prompt: ref(''), placeholder: () => '', sendLabel: () => say('分析中…', 'Analyzing…'),
  maxLength: 0, pending: () => thinking.value, controlsOnly: () => true, disabled: () => true,
  canSend: () => false, submit: () => {}, close: closeReview,
}, () => reviewing.value)
let revision = 0
function closeReview () {
  reviewing.value = false
  revision++
  thinking.value = false
  advice.value = ''
}
watch([() => props.jobId, () => props.kind, providerId, detail, () => model.value?.value, zh], () => {
  closeReview()
  problem.value = ''
})
onBeforeUnmount(() => { revision++ })

async function analyze () {
  if (!diagnosis.value || !model.value || thinking.value || !services.requestCanvasText) return
  if (props.inAssistant) {
    reviewing.value = true
    focus()
  }
  const token = ++revision
  thinking.value = true
  advice.value = problem.value = ''
  try {
    const response = await services.requestCanvasText(diagnosisRequest(diagnosis.value, model.value, zh.value))
    if (token !== revision) return
    const next = response.ok && diagnosisAdvice(response.text)
    if (!next) throw new Error()
    advice.value = next
    if (reviewing.value) record(failureHelp(cause.value, zh.value), next, analysisTitle())
  } catch {
    if (token === revision) problem.value = say('AI 暂时无法提供建议，仍可使用上面的本地诊断。', 'AI advice unavailable. The local diagnosis still applies.')
  } finally {
    if (token === revision) thinking.value = false
  }
}

async function retry () {
  if (!task.value || !canRetry.value || busy.value) return
  closeReview()
  const token = ++revision
  problem.value = ''
  try { await recovery.retry(task.value, !!fix.value) } catch (error) {
    if (token === revision) problem.value = safeFailureDetail(error instanceof Error ? error.message : String(error))
  }
}
</script>

<template>
  <div class="task-recovery" :data-cause="cause" @pointerdown.stop>
    <div class="recovery-help">
      <template v-if="fix">{{ say('参数不兼容，建议', 'Unsupported setting. ') }}<strong>{{ fix }}</strong>{{ say('。', '.') }}</template>
      <template v-else>{{ failureHelp(cause, zh) }}</template>
    </div>
    <Teleport v-if="target" :to="target">
      <div class="recovery-advice" role="status">
        <strong>{{ failureHelp(cause, zh) }}</strong>
        <p>{{ thinking ? say('正在分析生成错误…', 'Analyzing the error…') : advice || problem }}</p>
        <UiButton v-if="!thinking" type="button" variant="secondary" size="xs" @click="closeReview">{{ say('返回对话', 'Return to chat') }}</UiButton>
      </div>
    </Teleport>
    <div v-if="advice && !reviewing" class="recovery-advice" role="status"><strong>AI</strong> {{ advice }}</div>
    <div v-if="problem && !reviewing" class="recovery-problem" role="alert">{{ problem }}</div>
    <div v-if="canRetry || canAnalyze" class="recovery-cost">
      {{ canRetry && canAnalyze ? say('重试或 AI 分析可能产生额外费用。', 'Retrying or asking AI may cost extra.')
        : canRetry ? say('重试可能产生额外费用。', 'Retrying may cost extra.') : say('AI 分析可能产生额外费用。', 'Asking AI may cost extra.') }}
    </div>
    <div class="recovery-actions">
      <UiButton v-if="settings" variant="secondary" size="xs" type="button" :disabled="busy" class="recovery-settings" @click="recovery.openSettings(providerId)">
        <Settings2 />{{ say('检查模型服务', 'Model providers') }}
      </UiButton>
      <UiButton v-if="canRetry" :variant="settings ? 'ghost' : 'secondary'" size="xs" type="button" class="recovery-retry"
        :disabled="busy" :title="say('重新提交此任务，可能产生费用', 'Resubmitting this job may incur charges')" @click="retry">
        <WandSparkles v-if="fix" /><RotateCw v-else />{{ fix ? say('修正并重试', 'Fix and retry') : say('重试', 'Retry') }}
      </UiButton>
      <UiButton v-if="reviewing && advice" variant="ghost" size="xs" type="button" @click="focus">{{ say('查看建议', 'View advice') }}</UiButton>
      <UiButton v-if="canAnalyze && model" variant="ghost" size="xs" type="button"
        class="recovery-ai" :disabled="busy || thinking" @click="analyze"
        :title="model.label + say(' · 只发送错误类别和参数标签，可能产生费用', ' · Shares only diagnostic labels. May incur charges.')">
        <LoaderCircle v-if="thinking" class="spin" /><Sparkles v-else />{{ thinking ? say('分析中', 'Analyzing') : say('AI 分析', 'Ask AI') }}
      </UiButton>
    </div>
    <UiCollapsible v-if="detail">
      <UiCollapsibleTrigger class="error-toggle" type="button"><ChevronRight />{{ say('错误详情', 'Error details') }}</UiCollapsibleTrigger>
      <UiCollapsibleContent><pre>{{ detail }}</pre></UiCollapsibleContent>
    </UiCollapsible>
  </div>
</template>

<style scoped>
.task-recovery { display: grid; gap: 7px; min-width: 0; text-align: left; color: var(--ui-muted); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
.recovery-help strong { color: var(--ui-ink); font-weight: 600; }
.recovery-advice { font-size: 12px; line-height: 1.6; padding: 10px 12px; overflow-wrap: anywhere; background: var(--ui-field); border-radius: 8px; }
.recovery-advice strong, .recovery-ai[data-slot] { color: var(--ui-accent-ink); }
.recovery-problem { color: var(--app-danger); }
.recovery-cost { font-size: 11px; }
.recovery-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.recovery-actions:empty { display: none; }
.recovery-actions button[data-slot] { gap: 4px; font-size: 12px; }
.recovery-actions svg { width: 13px; height: 13px; }
.error-toggle { display: inline-flex; align-items: center; gap: 3px; border: 0; padding: 0; color: inherit; background: transparent; cursor: pointer; font-size: 11px; }
.error-toggle svg { width: 12px; height: 12px; }
.error-toggle[aria-expanded=true] svg { transform: rotate(90deg); }
pre { white-space: pre-wrap; user-select: text; font: inherit; max-height: 90px; overflow: auto; margin: 4px 0 0; }
.spin { animation: recovery-spin 1s linear infinite; }
@keyframes recovery-spin { to { transform: rotate(360deg); } }
</style>
