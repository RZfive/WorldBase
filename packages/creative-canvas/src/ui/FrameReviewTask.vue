<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useCanvasHost } from '../host-ui'
import type { StudioLanguageModelOption } from './image-studio-utils'
import { useCanvasAssistantTask } from './use-canvas-assistant'

const props = defineProps<{
  title: string
  video: boolean
  model?: StudioLanguageModelOption
  askAI: (instruction: string, input: string, frame: string) => Promise<string>
  capture: () => Promise<string | null>
}>()
const emit = defineEmits<{ close: [] }>()
const { ui: { UiButton } } = useCanvasHost()
const { locale } = useI18n()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const request = ref(say('检查画面构图、主体比例和光线，给出具体的改进建议。', 'Check framing, proportions and lighting. Suggest specific improvements.'))
const frame = ref('')
const pending = ref(false)
const error = ref('')
const scope = () => say('AI 检查', 'Review') + ' · ' + props.title
const canSend = computed(() => !!frame.value && !!props.model?.supportsVision && !!request.value.trim() && !pending.value)
let revision = 0
let previous = ''
const { target, record } = useCanvasAssistantTask({
  mode: 'check', title: scope, prompt: request, maxLength: 2000,
  placeholder: () => say('还想检查画面的哪一处？', 'What else should I look at?'),
  sendLabel: () => pending.value ? say('正在检查…', 'Reviewing…') : say('检查画面', 'Review frame'),
  pending: () => pending.value, disabled: () => pending.value, canSend: () => canSend.value,
  submit, close: () => { revision++; emit('close') },
})

// Keep the exact previewed pixels for follow-ups. They never enter project storage.
async function capture () {
  const token = ++revision
  previous = frame.value = error.value = ''
  const data = await props.capture().catch(() => null)
  if (token !== revision) return
  if (data) frame.value = data
  else error.value = props.video ? say('请先在画布播放视频，再取当前帧。', 'Play the video on the canvas, then capture the frame.')
    : say('暂时无法读取该图片。', 'Could not load this picture.')
}
async function submit () {
  if (!canSend.value) return
  const token = ++revision
  const question = request.value.trim()
  pending.value = true
  error.value = ''
  try {
    const result = await props.askAI(
      'Review only the attached still frame. Answer the question in its language with concise, concrete observations. Do not infer motion or audio. Do not claim changes were applied.',
      JSON.stringify({ question, previous: previous || undefined }), frame.value,
    )
    if (revision !== token) return
    if (!result.trim()) throw new Error(say('未收到检查结果。', 'No review returned.'))
    previous = result.slice(0, 4000)
    request.value = ''
    record(question, result, scope())
  } catch (reason) {
    if (revision !== token) return
    const message = reason instanceof Error ? reason.message : String(reason)
    record(question, '', scope(), message)
  } finally {
    if (revision === token) pending.value = false
  }
}
onMounted(capture)
onBeforeUnmount(() => { revision++ })
</script>

<template>
  <Teleport v-if="target" :to="target">
    <div class="frame-review">
      <img v-if="frame" :src="frame" :alt="title">
      <span role="status">{{ error || (!frame ? say('正在读取画面…', 'Loading frame…')
        : !model?.supportsVision ? say('请选择支持视觉的模型。', 'Select a vision model.')
        : say('发送时只附上这张画面，原素材保持不变。', 'Only this still is attached. Your source stays unchanged.')) }}</span>
      <UiButton v-if="video || error" type="button" variant="secondary" size="xs" :disabled="pending || (!error && !frame)" @click="capture">
        {{ video ? say('取当前帧', 'Current frame') : say('重试', 'Retry') }}
      </UiButton>
    </div>
  </Teleport>
</template>

<style scoped>
.frame-review { display: flex; align-items: center; gap: 9px; padding: 9px; font-size: 12px; color: var(--ui-muted); }
.frame-review img { width: 68px; height: 52px; object-fit: contain; border-radius: 6px; background: var(--studio-matte); }
.frame-review span { flex: 1; }
</style>
