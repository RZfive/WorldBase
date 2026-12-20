<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, shallowRef, watch } from 'vue'
import { Check, FileText, RefreshCw, Sparkles } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useCanvasHost } from '../host-ui'
import type { CanvasNode } from '../document'
import { splitScript } from '../storyboard'
import { planShots } from '../storyboard-ai'
import type { AskCanvasAI, ShotDraft } from '../storyboard-ai'
import { studioStarters } from '../studio-starters'
import type { StudioStarter } from '../studio-starters'
import { useCanvasAssistantTask } from './use-canvas-assistant'

const props = defineProps<{
  modelValue: string
  notes: CanvasNode[]
  askAI: AskCanvasAI
  languageModel?: string
  busy: boolean
}>()
const emit = defineEmits<{
  'update:modelValue': [text: string]
  add: [shots: (string | ShotDraft)[]]
  close: []
}>()
const { ui: { UiButton, UiNativeSelect } } = useCanvasHost()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const samples = computed(() => studioStarters(zh.value).slice(0, 3))
const brief = computed({ get: () => props.modelValue, set: text => emit('update:modelValue', text) })
const lines = computed(() => splitScript(brief.value))
const manual = ref(false)
const count = ref(0)
const pending = ref(false)
const error = ref('')
const preview = ref<ShotDraft[]>([])
const editing = ref(false)
const feedback = ref('')
const revising = computed(() => !!preview.value.length && !editing.value)
const prompt = computed({
  get: () => revising.value ? feedback.value : brief.value,
  set: text => {
    if (revising.value) feedback.value = text
    else brief.value = text
  },
})
type ShotRequest = { prompt: string; brief: string; previousDraft?: ShotDraft[]; count: number }
const lastRequest = shallowRef<ShotRequest>()
let previewBrief = ''
const sample = ref(false)
const locked = computed(() => props.busy || pending.value)
const canSend = () => !locked.value && !!prompt.value.trim()
const canRetry = computed(() => !locked.value && !manual.value && !!lastRequest.value &&
  (!prompt.value.trim() || prompt.value.trim() === lastRequest.value.prompt))
const scope = () => say('AI 拆镜', 'AI breakdown')
const { target, focus, record } = useCanvasAssistantTask({
  mode: 'board',
  title: scope,
  prompt,
  placeholder: () => revising.value ? say('想调整哪一镜？可以继续描述…', 'What would you like to change about these shots?')
    : manual.value ? say('每行写一个镜头，空行会跳过。', 'One shot per line. Blank lines are skipped.')
      : say('写下故事想法，或粘贴完整剧本…', 'Describe your story or paste a script…'),
  sendLabel: () => manual.value ? say(`添加 ${lines.value.length} 个镜头`, `Add ${lines.value.length} shots`)
    : pending.value ? say('正在拆镜…', 'Planning…') : revising.value ? say('调整分镜', 'Revise shots') : say('生成分镜预览', 'Preview shots'),
  maxLength: 20000,
  disabled: () => locked.value,
  canSend,
  pending: () => pending.value,
  submit: plan,
  close: () => { cancel(); emit('close') },
})

let revision = 0
function cancel () {
  revision++
  pending.value = false
}
onBeforeUnmount(cancel)
onDeactivated(cancel)
watch([() => props.languageModel, () => props.busy, zh], () => {
  if (!pending.value) return
  cancel()
  error.value = say('创作设置已变化，请重新拆镜。', 'The setup changed. Please plan the shots again.')
})
watch(manual, () => { error.value = ''; focus() })
function showSample (starter: StudioStarter) {
  if (locked.value) return
  sample.value = true
  previewBrief = starter.summary
  brief.value = starter.summary
  lastRequest.value = undefined
  error.value = ''
  feedback.value = ''
  editing.value = false
  preview.value = starter.shots.map(shot => ({
    title: shot.title, prompt: shot.action, motion: shot.motion,
    duration: shot.seconds,
  }))
  focus()
}
function edit () {
  if (locked.value) return
  editing.value = !editing.value
  if (!editing.value) manual.value = false
  error.value = ''
  focus()
}
function plan () {
  if (!canSend()) return
  if (manual.value) return emit('add', lines.value)
  const text = prompt.value.trim()
  return generate(revising.value
    ? { prompt: text, brief: previewBrief, previousDraft: preview.value, count: 0 }
    : { prompt: text, brief: text, count: count.value })
}
function retry () {
  if (canRetry.value && lastRequest.value) return generate(lastRequest.value)
}
async function generate (attempt: ShotRequest) {
  const request = ++revision
  const { prompt: text, previousDraft } = attempt
  lastRequest.value = attempt
  pending.value = true
  error.value = ''
  try {
    const input = previousDraft
      ? JSON.stringify({ brief: attempt.brief, previousDraft, requestedChanges: text }) : text
    const ask: AskCanvasAI = previousDraft
      ? (instruction, input) => props.askAI(instruction + '\nApply requestedChanges to previousDraft. Keep unaffected shots and return the entire revised storyboard.', input)
      : props.askAI
    const shots = await planShots(ask, input, zh.value, { count: attempt.count })
    if (request !== revision) return
    preview.value = shots
    previewBrief = attempt.brief
    sample.value = false
    editing.value = false
    feedback.value = ''
    const titles = shots.slice(0, 3).map(shot => shot.title).join(say('、', ', ')) + (shots.length > 3 ? '…' : '')
    record(text, say(`已拟好 ${shots.length} 个镜头。 ${titles}`, `Drafted ${shots.length} shots. ${titles}`), scope())
  } catch (reason) {
    if (request !== revision) return
    error.value = reason instanceof Error ? reason.message : String(reason)
    record(text, '', scope(), error.value)
  } finally {
    if (request === revision) pending.value = false
  }
}
function apply () {
  if (props.busy || !preview.value.length) return
  cancel()
  if (!sample.value) record(say('添加分镜', 'Add shots'), say(`已添加 ${preview.value.length} 个镜头草稿。尚未生成图片或视频。`, `Added ${preview.value.length} shot drafts. No images or videos generated.`), scope())
  emit('add', preview.value)
}
</script>

<template>
  <Teleport v-if="target" :to="target">
    <section class="composer" :aria-busy="pending">
      <template v-if="!revising">
        <div class="bar modes">
          <UiButton variant="ghost" size="xs" :disabled="locked" :aria-pressed="!manual" @click="manual = false"><Sparkles />{{ scope() }}</UiButton>
          <UiButton variant="ghost" size="xs" :disabled="locked" :aria-pressed="manual" @click="manual = true"><FileText />{{ say('逐行添加', 'One per line') }}</UiButton>
          <UiNativeSelect v-if="!manual" as-child><select :disabled="locked" :value="count" :aria-label="say('镜头数量', 'Shot count')" @change="count = Number(($event.target as HTMLSelectElement).value)">
            <option v-for="n in [0, 3, 4, 6, 8, 12]" :key="n" :value="n">{{ n ? say(n+' 个镜头', n+' shots') : say('自动分配镜头', 'Auto count') }}</option>
          </select></UiNativeSelect>
          <UiNativeSelect v-if="notes.length" as-child><select :disabled="locked" :aria-label="say('从画布便签读取', 'Use canvas note')" @change="brief = ($event.target as HTMLSelectElement).value; focus()">
            <option disabled selected value="">{{ say('从便签读取', 'Use note') }}</option>
            <option v-for="note in notes" :key="note.id" :value="note.text">{{ note.title }}</option>
          </select></UiNativeSelect>
        </div>
        <p v-if="manual">{{ say('发送后按行直接添加草稿。', 'Send to add one draft per line.') }}</p>
        <div v-if="!manual && !brief.trim() && (!preview.length || sample)" class="examples">
          <UiButton v-for="item in samples" :key="item.id" variant="custom" class="example" :disabled="locked" @click="showSample(item)">
            <img :src="item.image" alt="" draggable="false">
            <span><strong>{{ item.title }}</strong><small>{{ say(item.shots.length+' 镜', item.shots.length+' shots') }}</small></span>
          </UiButton>
        </div>
      </template>
      <template v-if="preview.length">
        <ol>
          <li v-for="(shot, i) in preview" :key="i">
            <b>{{ String(i + 1).padStart(2, '0') }}</b>
            <div><strong>{{ shot.title }}</strong><p>{{ shot.prompt }}</p><small>{{ shot.motion }} · {{ shot.duration }}s</small></div>
          </li>
        </ol>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
      <div v-if="preview.length || (error && lastRequest)" class="bar apply">
        <small v-if="preview.length">{{ sample ? say('示例 · ', 'Sample · ') : '' }}{{ preview.reduce((n, s) => n+s.duration, 0) }}s</small>
        <UiButton v-if="preview.length" variant="ghost" size="xs" :disabled="locked" @click="edit">{{ editing ? say('继续调整', 'Revise draft') : say('修改原要求', 'Edit brief') }}</UiButton>
        <UiButton v-if="lastRequest && !manual && (!editing || error)" variant="ghost" size="xs" :disabled="!canRetry" @click="retry"><RefreshCw />{{ say('重试', 'Retry') }}</UiButton>
        <UiButton v-if="preview.length" variant="default" size="xs" class="apply-shots" :disabled="busy" @click="apply"><Check />{{ say('添加 '+preview.length+' 个镜头', 'Add '+preview.length+' shots') }}</UiButton>
      </div>
    </section>
  </Teleport>
</template>

<style scoped>
.composer { display: grid; grid-template-columns: minmax(0,1fr); min-width: 0; gap: 7px; padding: 6px 12px; }
p, ol { margin: 0; }
.bar { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.modes [aria-pressed=true], b { color: var(--ui-accent-ink); }
p, small { color: var(--ui-muted); line-height: 1.6; font-size: 12px; overflow-wrap: anywhere; }
p[role=alert] { color: var(--app-danger); }
.modes [aria-pressed=true] { background: var(--app-accent-soft); }
.modes :deep([data-native-select-trigger]) { max-width: 150px; height: 28px; font-size: 12px; }
.examples { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: 6px; }
.example { display: flex; position: relative; text-align: left; border: 0; border-radius: 8px; overflow: hidden; height: 82px; cursor: pointer; padding: 0; }
.example img, .example span { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.example span { display: flex; flex-direction: column; justify-content: end; padding: 7px; background: linear-gradient(transparent 15%, #080912c9); }
.example strong, .example small { color: white; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; font-size: 12px; }
.example:hover { outline: 2px solid var(--ui-accent-ink); outline-offset: 2px; }
ol { display: grid; padding: 0; list-style: none; max-height: 256px; overflow-y: auto; }
li { display: flex; gap: 8px; padding: 6px 0; font-size: 13px; overflow-wrap: anywhere; }
li + li { border-top: 1px solid var(--ui-stroke); }
li b { font: 12px/20px var(--studio-mono); }
li p { color: var(--ui-ink); }
.apply { justify-content: end; }
.apply small { margin-right: auto; }
</style>
