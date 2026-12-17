<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowRight, Check, CheckCheck, ChevronLeft, ChevronRight, CircleAlert, Eye, ListOrdered, LoaderCircle, RotateCcw, Scissors, SlidersHorizontal, Sparkles, Square, X } from '@lucide/vue'
import { useCanvasHost } from '../host-ui'
import type { CanvasGuide, CanvasNode, CanvasProject, GuideStep } from '../document'
import { guideCut, guideProgress } from '../guide'
import { reviewGuideFrame, refineGuideNode, type GuideNodeDraft } from '../guide-ai'
import { canvasDraftStep, type CanvasRuntimeStep, type CanvasWorkflowRun } from '../workflow'
import { videoModelsForInput } from '../contracts/creative-canvas-video'
import type { StudioLanguageModelOption, StudioModelOption } from './image-studio-utils'
import { recoveryKey } from './studio-recovery'
import StudioTaskRecovery from './StudioTaskRecovery.vue'
import CanvasNodeIcon from './CanvasNodeIcon.vue'

const props = defineProps<{
  guide: CanvasGuide
  project: CanvasProject
  nodes: CanvasNode[]
  selectedId: string | null
  askAI: (instruction: string, input: string, frame?: string) => Promise<string>
  languageModel?: StudioLanguageModelOption
  loadFrame: (node: CanvasNode, player?: HTMLVideoElement) => Promise<string | null>
  modelsFor: Parameters<typeof canvasDraftStep>[2]
  workflow?: CanvasWorkflowRun
  busy: boolean
}>()
type Revision = GuideNodeDraft & { motion?: string; observation?: string }
const emit = defineEmits<{
  close: []
  plan: []
  focus: [id?: string]
  settings: [id: string]
  update: [step: GuideStep, patch: Partial<Revision> & { model?: StudioModelOption }]
  review: [step: GuideStep, next?: string]
  retake: [step: GuideStep, revision?: Revision]
  generate: [steps: CanvasRuntimeStep[]]
  stop: []
  cut: [fresh?: boolean]
  preview: [id: string]
}>()
const { ui: { UiButton, UiInput, UiNativeSelect, UiTextarea } } = useCanvasHost()
const { locale } = useI18n()
const recovery = inject(recoveryKey, null)
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const body = ref<HTMLElement>()
const player = ref<HTMLVideoElement>()
const feedback = ref('')
const revising = ref(false)
const error = ref('')
const revision = ref<Revision>()
const batch = ref(false)
const locked = computed(() => props.busy || revising.value)
const byId = computed(() => new Map(props.nodes.map(node => [node.id, node])))
const rows = computed(() => guideProgress(props.guide, props.nodes).map(row => {
  const { node, step } = row
  const draft = node && !row.ready && !row.busy ? canvasDraftStep(props.project, node, props.modelsFor) : undefined
  const options = props.modelsFor(step.kind, !!draft?.inputs.length)
  const models = draft?.video ? videoModelsForInput(options, draft.video.mode, !!draft.video.lastFrameId) : options
  const model = models.find(item => item.value === draft?.model)
  const missingInput = draft?.inputs.find(id => !byId.value.get(id)?.src)
  const inputOutsideGuide = missingInput && !props.guide.steps.some(item => item.nodeId === missingInput)
  const issue = !node ? say('节点已移除，可在画布撤销。', 'Node removed. You can undo this on the canvas.')
    : row.ready || row.busy ? ''
      : node.assetId || (node.jobId && node.status !== 'error') ? say('暂时无法读取素材，请检查任务队列。', 'Media unavailable. Check the queue.')
        : inputOutsideGuide ? say('请先在画布完成外部参考节点。', 'Complete the linked reference on the canvas first.')
        : !draft || draft.issue === 'prompt' ? say('请检查提示词和长度。', 'Check the prompt and its length.')
          : draft.issue === 'inputs' || draft.kind !== step.kind ? say('请检查节点的输入连线。', 'Check the input connections.')
            : draft.issueDetail || (!model || draft.issue ? say('请在「设置 → 模型服务」启用匹配的生成模型。', 'Enable a compatible generator in Model Providers.') : '')
  return { ...row, draft, models, model, missingInput, issue }
}))
const index = computed(() => rows.value.findIndex(row => row.step.nodeId === props.selectedId))
const current = computed(() => rows.value[index.value])
const ready = computed(() => rows.value.filter(row => row.ready).length)
const pending = computed(() => rows.value.filter(row => !row.ready))
const remaining = computed(() => rows.value.filter(row => row.node && !row.reviewed))
const next = computed(() => remaining.value.find(row => row !== current.value))
const totalTime = computed(() => rows.value.reduce((time, { node, step }, i, all) =>
  step.kind === 'audio' || (step.kind === 'image' && all[i + 1]?.step.shot === step.shot)
    ? time : time + (node?.video?.duration ?? step.duration), 0))
const cut = computed(() => guideCut(props.guide, props.nodes, props.project.edges))
const timeline = computed(() => byId.value.get(props.guide.timelineId ?? ''))
const result = computed(() => {
  const edge = props.project.edges.findLast(edge => edge.from === timeline.value?.id && edge.role === 'render')
  return edge && byId.value.get(edge.to)
})
const title = computed(() => byId.value.get(props.guide.noteId)?.title ?? props.project.title)
const run = computed(() => props.workflow?.guided && props.workflow.steps.some(task => rows.value.some(row => row.step.nodeId === task.nodeId)) ? props.workflow : undefined)
const lastError = computed(() => {
  const turn = props.project.conversation?.find(item => item.id === run.value?.id)
  return turn?.operations?.find(op => op.state === 'error' && (!current.value || op.nodeId === current.value.step.nodeId))?.detail
})
const canBatch = computed(() => pending.value.length > 1 && pending.value.every(item => item.draft && !item.issue &&
  item.draft.inputs.every(id => byId.value.get(id)?.src || pending.value.some(row => row.step.nodeId === id))))
const batchModels = computed(() => {
  const counts = new Map<string, number>()
  for (const { model } of pending.value) if (model) counts.set(model.label, (counts.get(model.label) ?? 0) + 1)
  return [...counts]
})
function status (row: typeof rows.value[number]) {
  if (row.busy) return say('生成中', 'Running')
  if (row.reviewed) return say('已确认', 'Approved')
  if (row.ready) return say('待检查', 'Review')
  if (!row.node) return say('已移除', 'Removed')
  if (row.issue || row.node.status === 'error') return say('需处理', 'Check')
  if (row.missingInput) return say('等素材', 'Waiting')
  return say('草稿', 'Draft')
}
function changeModel (value: string) {
  const model = current.value.models.find(item => item.value === value)
  if (model) emit('update', current.value.step, { model })
}

let serial = 0
function reset () {
  serial++
  revising.value = false
  revision.value = undefined
  error.value = ''
  batch.value = false
}
watch([() => props.selectedId, () => props.guide], () => {
  reset()
  feedback.value = ''
  if (body.value) body.value.scrollTop = 0
})
// Keep approvals tied to the exact prompts, inputs and models the user saw.
const signature = computed(() => JSON.stringify([props.languageModel?.value, props.languageModel?.supportsVision, props.busy, props.guide.noteId,
  rows.value.map(row => [row.step.nodeId, row.node?.jobId, row.node?.assetId, row.node?.status, row.node?.prompt, row.node?.video, row.draft, row.ready])]))
watch(signature, reset)
onBeforeUnmount(reset)
onDeactivated(reset)
async function refine () {
  const { node, step, ready } = current.value
  if (!node || locked.value || !node.prompt?.trim()) return
  reset()
  const request = serial
  revising.value = true
  const context = [props.guide.brief, props.guide.concept, props.guide.aspect,
    ...rows.value.map(row => [row.node?.title, row.node?.video?.duration ?? row.step.duration, row.node?.prompt?.slice(0, 300)].join(' · '))]
  try {
    const input = { kind: step.kind, prompt: node.prompt, why: step.why,
      check: step.check, motion: node.video?.motion, context: context.join('\n'), feedback: feedback.value }
    const frame = ready ? await props.loadFrame(node, player.value) : null
    if (request !== serial) return
    if (ready && !frame) throw new Error(say('无法读取画面，请等素材加载完成后重试。', 'Frame unavailable. Let the media load and try again.'))
    const draft = frame
      ? await reviewGuideFrame((instruction, text) => props.askAI(instruction, text, frame), input, zh.value)
      : await refineGuideNode(props.askAI, input, zh.value)
    if (request !== serial) return
    revision.value = draft
    void nextTick(() => body.value?.querySelector('.proposal')?.scrollIntoView({ block: 'nearest' }))
  } catch (reason) {
    if (request === serial) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (request === serial) revising.value = false
  }
}
function apply () {
  if (!revision.value || locked.value) return
  if (current.value.ready) emit('retake', current.value.step, revision.value)
  else emit('update', current.value.step, revision.value)
  feedback.value = ''
  reset()
}
function generateBatch () {
  if (!batch.value || locked.value || !canBatch.value) return
  batch.value = false
  emit('generate', pending.value.map(row => row.draft!))
  emit('focus')
}
</script>

<template>
  <aside class="guide-panel" :aria-label="say('AI 带做', 'AI guide')">
    <header>
      <Sparkles /><strong>{{ say('AI 带做', 'AI guide') }}</strong>
      <small role="status">{{ ready }} / {{ rows.length }} {{ say('已生成', 'ready') }}</small>
      <UiButton v-if="current" size="icon-xs" variant="ghost" :aria-label="say('查看全部步骤', 'All steps')" @click="emit('focus')"><ListOrdered /></UiButton>
      <UiButton size="icon-xs" variant="ghost" :aria-label="say('收起带做', 'Hide guide')" @click="emit('close')"><X /></UiButton>
    </header>
    <div class="meter" aria-hidden="true"><i v-for="row in rows" :key="row.step.nodeId" :class="{ done: row.ready, here: current === row || row.busy }" /></div>
    <div ref="body" class="guide-scroll">
      <template v-if="current?.node">
        <nav>
          <UiButton size="icon-xs" variant="ghost" :aria-label="say('上一步', 'Previous step')" @click="emit('focus', rows[index - 1]?.step.nodeId)"><ChevronLeft /></UiButton>
          <UiButton size="xs" variant="ghost" @click="emit('focus')">{{ say('第 ' + (index + 1) + ' 步', 'Step ' + (index + 1)) }} / {{ rows.length }}</UiButton>
          <UiButton size="icon-xs" variant="ghost" :aria-label="say('下一步', 'Next step')" @click="emit('focus', rows[index + 1]?.step.nodeId)"><ChevronRight /></UiButton>
          <small>{{ status(current) }}</small>
        </nav>
        <div class="step-title">
          <CanvasNodeIcon :kind="current.step.kind" />
          <h3>{{ current.node.title }}</h3>
          <small v-if="current.step.shot">{{ current.node.video?.duration ?? current.step.duration }}s</small>
        </div>
        <p class="direction">{{ current.step.why }}</p>
        <div v-if="current.ready" class="guide-media">
          <img v-if="current.node.kind === 'image'" :src="current.node.src" :alt="current.node.title">
          <video v-else-if="current.node.kind === 'video'" ref="player" :key="current.node.id" crossorigin="anonymous" :src="current.node.src" controls playsinline preload="auto" />
          <audio v-else :src="current.node.src" controls preload="metadata" />
        </div>
        <div class="tip">
          <span><Eye :size="14" />{{ current.ready ? say('检查结果', 'Review the result') : say('检查要点', 'What to check') }}</span>
          <p>{{ current.step.check }}</p>
        </div>
        <template v-if="!current.ready && !current.busy">
          <label>{{ current.step.kind === 'audio' ? say('朗读内容', 'Script') : say('生成提示词', 'Prompt') }}
            <UiTextarea as-child><textarea :key="current.step.nodeId" rows="4" :value="current.node.prompt" :disabled="locked || !!revision"
              :maxlength="current.step.kind === 'audio' ? 4096 : current.step.kind === 'video' ? 1650 : 4000"
              @change="emit('update', current.step, { prompt: ($event.target as HTMLTextAreaElement).value })" /></UiTextarea>
          </label>
          <label v-if="current.node.video">{{ say('运镜', 'Camera') }}
            <UiInput as-child><input :value="current.node.video.motion" maxlength="300" :disabled="locked || !!revision"
              @change="emit('update', current.step, { motion: ($event.target as HTMLInputElement).value })"></UiInput>
          </label>
          <div v-if="!revision" class="line">
            <UiInput as-child><input v-model="feedback" :disabled="locked" maxlength="800" :aria-label="say('改稿要求', 'Revision request')"
              :placeholder="say('说说想改哪里，或直接优化', 'Optional direction')" @keydown.enter.prevent="!$event.isComposing && refine()"></UiInput>
            <UiButton size="sm" variant="secondary" class="guide-refine" :disabled="locked || !current.node.prompt?.trim() || !languageModel" :title="languageModel?.label" @click="refine">
              <LoaderCircle v-if="revising" class="spin" /><Sparkles v-else />{{ say('AI 改稿', 'Revise') }}
            </UiButton>
          </div>
          <div class="line">
            <UiNativeSelect v-if="current.models.length" as-child><select :value="current.model?.value ?? ''" :aria-label="say('生成模型', 'Generation model')" :disabled="locked" @change="changeModel(($event.target as HTMLSelectElement).value)">
              <option v-if="!current.model" disabled value="">{{ say('选择生成模型', 'Choose model') }}</option>
              <option v-for="model in current.models" :key="model.value" :value="model.value">{{ model.label }}</option>
            </select></UiNativeSelect>
            <UiButton variant="ghost" size="xs" :disabled="locked" @click="emit('settings', current.step.nodeId)"><SlidersHorizontal />{{ say('参数', 'Settings') }}</UiButton>
          </div>
          <StudioTaskRecovery v-if="current.node.status === 'error' && !current.issue" :kind="current.step.kind"
            :job-id="current.node.jobId" :provider-id="current.node.providerId" :error="current.node.error || lastError" :disabled="locked" guided />
          <p v-else-if="current.issue || current.node.error || lastError" role="alert">{{ current.issue || current.node.error || lastError }}
            <UiButton v-if="!current.models.length && recovery" variant="ghost" size="xs" @click="recovery.openSettings(current.node.providerId)">{{ say('检查模型服务', 'Model providers') }}</UiButton>
          </p>
          <small v-else>{{ say('AI 改稿和媒体生成可能产生费用。', 'Revisions and generation may incur fees.') }}</small>
        </template>
        <template v-else-if="current.ready && !revision">
          <p v-if="current.step.kind === 'audio'">{{ current.node.prompt }}</p>
          <template v-if="current.node.kind !== 'audio' && languageModel?.supportsVision">
            <UiButton variant="secondary" size="sm" class="guide-critique" :disabled="locked || !current.node.prompt" @click="refine">
              <LoaderCircle v-if="revising" class="spin" /><Sparkles v-else />{{ current.node.kind === 'video' ? say('AI 点评当前帧', 'Review this frame') : say('AI 点评这张图', 'Review this image') }}
            </UiButton>
            <small>{{ say('点击后会把单帧画面和创作说明发送给 ', 'Sends one frame and creative notes to ') + languageModel.label + say('，可能收费。', '. Fees may apply.') }}</small>
          </template>
          <small v-else-if="current.node.kind !== 'audio'">{{ say('切换到支持视觉的语言模型，可以让 AI 点评画面。', 'Choose a vision model for feedback on this frame.') }}</small>
          <UiButton size="sm" variant="ghost" :disabled="locked || rows.some(row => row.busy)" @click="emit('retake', current.step)">
            <RotateCcw />{{ say('保留原片，另做一版', 'Keep original and retake') }}
          </UiButton>
        </template>
        <p v-if="error" role="alert">{{ error }}</p>
        <div v-if="revision" class="proposal">
          <p v-if="revision.observation" class="observation">{{ revision.observation }}</p>
          <strong>{{ say('AI 建议', 'Suggested revision') }}</strong>
          <p>{{ revision.prompt }}</p><p v-if="revision.motion">{{ revision.motion }}</p>
          <p>{{ revision.why }}</p><p>{{ revision.check }}</p>
          <div class="line">
            <UiButton size="xs" variant="secondary" @click="reset">{{ say('保留原稿', 'Keep original') }}</UiButton>
            <UiButton size="xs" variant="default" class="guide-apply" :disabled="locked" @click="apply"><Check />{{ current.ready ? say('另建草稿', 'New draft') : say('应用改稿', 'Apply') }}</UiButton>
          </div>
        </div>
      </template>
      <template v-else>
        <div>
          <h3>{{ title }}</h3>
          <small>{{ guide.aspect }} · {{ totalTime }}s · {{ say('共 ' + rows.length + ' 个生成步骤', rows.length + ' generation steps') }}</small>
        </div>
        <p class="direction">{{ guide.concept }}</p>
        <div class="steps">
          <UiButton v-for="(row, i) in rows" :key="row.step.nodeId" variant="custom" class="guide-row" :disabled="!row.node" :title="row.issue || row.step.why" @click="emit('focus', row.step.nodeId)">
            <span class="number">{{ String(i + 1).padStart(2, '0') }}</span>
            <img v-if="row.ready && row.node?.kind === 'image'" :src="row.node.src" alt="">
            <CanvasNodeIcon v-else :kind="row.step.kind" />
            <span class="row-name">{{ row.node?.title ?? say('节点已移除', 'Removed') }}</span>
            <small :class="{ warning: row.issue || row.node?.status === 'error', success: row.ready }">
              <LoaderCircle v-if="row.busy" class="spin" /><CheckCheck v-else-if="row.reviewed" />
              <CircleAlert v-else-if="row.issue" />{{ status(row) }}
            </small>
          </UiButton>
        </div>
        <div class="tip">
          <span><Scissors :size="14" />{{ say('剪辑思路', 'Editing direction') }}</span>
          <p>{{ guide.edit }}</p>
        </div>
        <p v-if="lastError" role="alert">{{ lastError }}</p>
        <UiButton v-if="result?.src" variant="secondary" size="sm" @click="emit('preview', result.id)"><Eye />{{ say('查看已导出的成片', 'View exported film') }}</UiButton>
        <UiButton v-if="timeline && cut.visualCount" variant="secondary" size="sm" :disabled="locked" @click="emit('cut', true)">{{ say('用最新素材另建粗剪', 'New edit from latest media') }}</UiButton>
        <UiButton variant="ghost" size="sm" :disabled="locked" @click="emit('plan')"><RotateCcw />{{ say('调整想法，重新设计', 'Revise the brief') }}</UiButton>
      </template>
    </div>
    <footer v-if="!revision">
      <template v-if="run?.state === 'running'">
        <strong role="status"><LoaderCircle class="spin" />{{ run.current || say('生成中…', 'Generating…') }}</strong>
        <UiButton variant="secondary" size="sm" @click="emit('stop')"><Square />{{ say('停止后续生成', 'Stop remaining jobs') }}</UiButton>
        <small>{{ say('已提交的任务会继续运行。', 'Submitted jobs will keep running.') }}</small>
      </template>
      <template v-else-if="batch">
        <strong>{{ say('将提交 ' + pending.length + ' 个生成任务', 'Submit ' + pending.length + ' jobs') }}</strong>
        <small v-for="[name, count] in batchModels" :key="name">{{ name }} × {{ count }}</small>
        <p>{{ say('按连线顺序生成，最多同时运行两项。模型调用可能收费。', 'Inputs run first, with up to two jobs at once. Model fees may apply.') }}</p>
        <div class="line">
          <UiButton variant="secondary" size="sm" @click="batch = false">{{ say('取消', 'Cancel') }}</UiButton>
          <UiButton variant="default" size="sm" class="guide-confirm-batch" :disabled="locked || !canBatch" @click="generateBatch">{{ say('确认批量生成', 'Confirm generation') }}</UiButton>
        </div>
      </template>
      <template v-else>
        <template v-if="current?.node">
          <UiButton v-if="current.ready" class="guide-next" variant="default" size="sm" :disabled="locked" @click="emit('review', current.step, next?.step.nodeId)">
            <Check />{{ next ? say('确认，继续下一步', 'Approve and continue') : say('确认，查看全片', 'Approve and review film') }}
          </UiButton>
          <UiButton v-else-if="current.missingInput && rows.some(row => row.step.nodeId === current.missingInput)" variant="default" size="sm" @click="emit('focus', current.missingInput)">
            {{ say('先完成参考素材', 'Finish input first') }}<ArrowRight />
          </UiButton>
          <UiButton v-else variant="default" size="sm" class="guide-generate"
            :disabled="locked || !current.draft || !!current.issue || !!current.missingInput" @click="current.draft && emit('generate', [current.draft])">
            <Sparkles />{{ current.busy ? say('生成中…', 'Generating…') : current.node.status === 'error' ? say('重试这一步', 'Retry step') :
              current.step.kind === 'image' ? say('生成这张图', 'Generate image') : current.step.kind === 'video' ? say('生成这段视频', 'Generate video') : say('生成旁白', 'Generate voiceover') }}
          </UiButton>
        </template>
        <UiButton v-else-if="next" :variant="pending.length && !timeline ? 'default' : 'secondary'" size="sm" class="guide-begin" :disabled="locked" @click="emit('focus', next.step.nodeId)">
          {{ !ready ? say('开始第一步', 'Start first step') : pending.length ? say('继续带做', 'Continue') : say('逐个检查素材', 'Review each asset') }}<ArrowRight />
        </UiButton>
        <UiButton v-if="canBatch" size="sm" variant="ghost" class="guide-batch" :disabled="locked" @click="batch = true">
          {{ say('批量生成剩余 ' + pending.length + ' 项', 'Generate remaining ' + pending.length + ' jobs') }}
        </UiButton>
        <template v-if="!current && (timeline || cut.visualCount)">
          <small v-if="!timeline && (cut.stills || cut.missing || cut.silent)">{{ say(
            '将使用 ' + cut.visualCount + ' 镜，含 ' + cut.stills + ' 张替代首帧，略过 ' + cut.missing + ' 镜' + (cut.silent ? '和旁白' : '') + '。',
            cut.visualCount + ' shots with ' + cut.stills + ' frame substitutes. Skipping ' + cut.missing + ' shots' + (cut.silent ? ' and narration' : '') + '.') }}</small>
          <UiButton :variant="pending.length && !timeline ? 'secondary' : 'default'" size="sm" class="guide-cut" :disabled="locked" @click="emit('cut')">
            <Scissors />{{ timeline ? say('继续剪辑与导出', 'Continue edit and export') : pending.length ? say('先用现有素材剪辑', 'Edit available media') : say('自动排片，去剪辑', 'Assemble and edit') }}
          </UiButton>
        </template>
      </template>
    </footer>
  </aside>
</template>

<style scoped>
.guide-panel {
  display: flex;
  flex-direction: column;
  width: clamp(320px, 29cqw, 394px);
  flex: none;
  min-height: 0;
  box-sizing: border-box;
  background: var(--ui-surface);
  border-left: 1px solid var(--ui-stroke);
  color: var(--ui-ink);
  overflow-wrap: anywhere;
  line-height: 1.55;
  user-select: text;
  -webkit-user-select: text;
}
header, nav, .line, .step-title, footer strong, .tip span, .guide-row, .guide-row small { display: flex; align-items: center; gap: 7px; min-width: 0; }
header { padding: 13px 14px 10px 18px; }
header > svg, .tip span, .success { color: var(--ui-accent-ink); }
header > svg, footer svg { width: 16px; height: 16px; flex: none; }
header strong { font-size: 14px; }
small, label { color: var(--ui-muted); font-size: 12px; }
header small, nav small, .step-title small { margin-left: auto; }
.meter { display: flex; flex: none; gap: 3px; margin: 0 18px; }
.meter i { height: 3px; background: var(--ui-stroke); border-radius: 3px; flex: 1; }
.meter .done { background: var(--ui-primary); }
.meter .here { background: var(--studio-accent-border); }
.guide-scroll { display: flex; flex-direction: column; flex: 1; gap: 14px; min-height: 0; padding: 16px 18px; overflow: auto; scrollbar-width: thin; overscroll-behavior: contain; }
.guide-scroll > * { flex: none; }
nav { gap: 1px; margin: -5px 0 -5px -6px; }
h3, p { margin: 0; }
h3 { font-size: 16px; font-weight: 620; line-height: 1.5; }
.step-title small { white-space: nowrap; }
.direction { line-height: 1.7; white-space: pre-wrap; }
.steps { display: grid; gap: 3px; margin-inline: -6px; }
.guide-row { width: 100%; background: transparent; border: 0; box-shadow: none; font-family: inherit; min-height: 42px; padding: 6px; border-radius: 9px; font-size: 13px; text-align: left; color: inherit; cursor: pointer; }
.guide-row:hover { background: var(--ui-field); }
.guide-row .number { font: 11px var(--studio-mono); color: var(--ui-muted); }
.guide-row img { width: 30px; height: 30px; object-fit: cover; border-radius: 8px; }
.guide-row .row-name { flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.guide-row small { gap: 3px; font-size: 11px; }
.guide-row small svg { width: 13px; height: 13px; }
.warning, [role=alert] { color: var(--studio-warning); }
.tip, .proposal { border-radius: 10px; background: var(--studio-selection); padding: 11px 13px; display: grid; gap: 6px; }
.tip span { font-size: 12px; font-weight: 600; }
.tip p, .proposal p { white-space: pre-wrap; }
.observation { padding-bottom: 8px; border-bottom: 1px solid var(--studio-accent-border); }
.guide-media { background: var(--studio-matte); border-radius: 10px; overflow: hidden; }
.guide-media > * { display: block; width: 100%; max-height: 30vh; object-fit: contain; }
.guide-media audio { height: 42px; }
label { display: grid; gap: 5px; }
label textarea, input, .line :deep([data-native-select-trigger]) { width: 100%; min-width: 0; background: var(--ui-field); border-radius: 9px; padding: 7px 9px; border: 1px solid var(--ui-stroke); color: var(--ui-ink); }
label textarea { line-height: 1.6; resize: vertical; min-height: 70px; }
.line { justify-content: flex-end; }
.line > :first-child:not(button) { min-width: 0; flex: 1; }
footer { flex: none; display: grid; gap: 7px; max-height: 45%; padding: 13px 18px; overflow: auto; border-top: 1px solid var(--ui-stroke); }
footer:empty { display: none; }
footer > button { width: 100%; }
footer > button[data-variant=default] { height: 35px; }
@container session (max-width: 635px) {
  .guide-panel { position: absolute; inset: 0 0 0 auto; z-index: 8; width: min(340px, 100%); box-shadow: var(--ui-shadow-floating); }
}
@media (prefers-reduced-motion: no-preference) {
  .spin { animation: spin .9s linear infinite; }
  @keyframes spin { to { transform: rotate(1turn); } }
}
</style>
