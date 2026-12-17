<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowRight, Clapperboard, Film, Image as ImageIcon, LoaderCircle, Sparkles, X } from '@lucide/vue'
import { videoModelsForInput } from '../contracts/creative-canvas-video'
import { planGuide } from '../guide-ai'
import type { GuideOptions, GuidePlan } from '../guide-ai'
import { useCanvasHost } from '../host-ui'
import StudioPortal from './StudioPortal.vue'
import type { AskCanvasAI } from '../storyboard-ai'
import type { StudioLanguageModelOption, StudioModelOption } from './image-studio-utils'

const props = defineProps<{
  askAI: AskCanvasAI
  languageModel?: string
  languageModels: StudioLanguageModelOption[]
  videoModels: StudioModelOption[]
  hasImage: boolean
  hasAudio: boolean
  initialBrief?: string
  replacing: boolean
  busy: boolean
}>()
const emit = defineEmits<{
  'language-model': [value: string]
  close: []
  plan: [plan: GuidePlan, brief: string, options: GuideOptions]
}>()
const { ui: { UiDialogFrame, UiDialogSurface, UiButton, UiNativeSelect, UiTextarea } } = useCanvasHost()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const title = computed(() => say('AI 带做', 'Create with AI'))
const sample = computed(() => say('一只蓝色纸船穿过雨后的老城，从巷口漂到河面，最后驶向金色夕阳。', 'A blue paper boat drifts through a rain-washed alley, onto the river and into the golden sunset.'))
const field = ref<HTMLTextAreaElement>()
const brief = ref(props.initialBrief ?? '')
const count = ref(3)
const aspect = ref<GuideOptions['aspect']>('16:9')
const narration = ref(false)
const modes = computed(() => [
  { value: 'frames', label: say('首帧转视频', 'Image to video'), icon: Clapperboard },
  { value: 'text', label: say('文字转视频', 'Text to video'), icon: Film },
  { value: 'stills', label: say('静帧短片', 'Still images'), icon: ImageIcon },
] as const)
const frames = computed(() => videoModelsForInput(props.videoModels, 'frames'))
const text = computed(() => videoModelsForInput(props.videoModels, 'text'))
const chosenMode = ref<GuideOptions['mode']>()
const mode = computed(() => chosenMode.value ?? (props.hasImage && frames.value.length ? 'frames'
  : text.value.length ? 'text' : props.hasImage ? 'stills' : 'frames'))
const video = computed(() => mode.value === 'stills' ? undefined : (mode.value === 'frames' ? frames : text).value[0])
const language = computed(() => props.languageModels.find(option => option.value === props.languageModel) ?? props.languageModels[0])
const missing = computed(() => {
  const needs = []
  if (mode.value !== 'text' && !props.hasImage) needs.push(say('生图', 'image'))
  if (mode.value !== 'stills' && !video.value) needs.push(mode.value === 'frames' ? say('图生视频', 'image-to-video') : say('文生视频', 'text-to-video'))
  if (narration.value && !props.hasAudio) needs.push(say('配音', 'speech'))
  return needs.join(say('、', ', '))
})
const pending = ref(false)
const error = ref('')
const errorMessage = ref<HTMLElement>()
watch(error, () => errorMessage.value?.scrollIntoView({ block: 'nearest' }), { flush: 'post' })
const locked = computed(() => props.busy || pending.value)
const canPlan = computed(() => !locked.value && !!language.value && !!brief.value.trim())

let serial = 0
function invalidate () {
  serial++
  pending.value = false
}
function close () {
  invalidate()
  emit('close')
}
// A provider refresh may replace options with identical objects. Only invalidate
// an in-flight request when the effective model or its capabilities change.
watch([() => language.value?.value, () => video.value?.value, () => video.value?.videoAdapter,
  () => props.busy, () => props.hasImage, () => props.hasAudio, zh], () => {
  if (pending.value) {
    invalidate()
    error.value = say('创作设置已变化，请重新设计。', 'The setup changed. Please create a new plan.')
  } else error.value = ''
})
async function submit () {
  if (!canPlan.value) return
  const request = ++serial
  const input = brief.value.trim()
  const options: GuideOptions = {
    mode: mode.value, count: count.value, aspect: aspect.value, narration: narration.value,
    fixedDurations: video.value?.videoAdapter === 'openai-compatible',
  }
  error.value = ''
  pending.value = true
  try {
    const plan = await planGuide(props.askAI, input, zh.value, options)
    if (request === serial && !props.busy) emit('plan', plan, input, options)
  } catch (reason) {
    if (request === serial) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (request === serial) pending.value = false
  }
}
onMounted(() => { void nextTick(() => field.value?.focus()) })
onDeactivated(invalidate)
onBeforeUnmount(invalidate)
</script>

<template>
  <StudioPortal>
    <UiDialogFrame :open="true" @close="close">
      <template #title>{{ title }}</template>
      <div class="guide-shade" @click.self="close">
        <UiDialogSurface>
          <form class="studio-home-portal guide-composer" @submit.prevent="submit">
            <header>
              <Sparkles :size="19" /><h2>{{ title }}</h2>
              <UiButton type="button" variant="ghost" size="icon-sm" :aria-label="say('关闭', 'Close')" @click="close"><X /></UiButton>
            </header>
            <div class="fields" :aria-busy="pending">
              <p>{{ say('AI 会为每个镜头设计节点，讲解创作思路，带你生成素材、剪辑并导出。', 'AI explains each shot and guides you from generating clips to editing and export.') }}</p>
              <div class="idea">
                <UiTextarea as-child><textarea ref="field" v-model="brief" class="guide-brief" rows="4" maxlength="20000" :disabled="locked"
                  :aria-label="say('短片创意', 'Film brief')" :placeholder="say('想拍怎样的短片？写下一句创意，或粘贴完整脚本。', 'Describe the film you want to make, or paste a script.')"
                  @keydown.enter.exact.meta.prevent="!$event.isComposing && submit()" @keydown.enter.exact.ctrl.prevent="!$event.isComposing && submit()" /></UiTextarea>
                <UiButton v-if="!brief.trim()" type="button" class="sample" variant="ghost" size="xs" :disabled="locked" :title="sample" @click="brief = sample; field?.focus()">
                  {{ say('试试示例「纸船旅行」', 'Try “Paper boat”') }}<ArrowRight />
                </UiButton>
              </div>
              <div class="modes" role="group" :aria-label="say('制作方式', 'Production mode')">
                <UiButton v-for="item in modes" :key="item.value" type="button" variant="secondary" size="sm" :disabled="locked" :aria-pressed="mode === item.value" @click="chosenMode = item.value">
                  <component :is="item.icon" />{{ item.label }}
                </UiButton>
              </div>
              <div class="options">
                <label>{{ say('镜头数', 'Shots') }}
                  <UiNativeSelect as-child><select v-model.number="count" :disabled="locked">
                    <option v-for="n in 8" :key="n" :value="n">{{ n }}</option>
                  </select></UiNativeSelect>
                </label>
                <label>{{ say('画幅', 'Aspect ratio') }}
                  <UiNativeSelect as-child><select v-model="aspect" :disabled="locked">
                    <option value="16:9">{{ say('横屏 16:9', '16:9') }}</option>
                    <option value="9:16">{{ say('竖屏 9:16', '9:16') }}</option>
                  </select></UiNativeSelect>
                </label>
                <label>{{ say('旁白', 'Voiceover') }}
                  <UiNativeSelect as-child><select v-model="narration" :disabled="locked">
                    <option :value="false">{{ say('无旁白', 'Off') }}</option>
                    <option :value="true">{{ say('AI 配音', 'AI voice') }}</option>
                  </select></UiNativeSelect>
                </label>
              </div>
              <label v-if="language">{{ say('语言模型', 'Language model') }}
                <UiNativeSelect as-child><select :value="language.value" :disabled="locked" :title="language.label"
                  @change="emit('language-model', ($event.target as HTMLSelectElement).value)">
                  <option v-for="model in languageModels" :key="model.value" :value="model.value">{{ model.label }}</option>
                </select></UiNativeSelect>
              </label>
              <p v-else role="status">{{ say('请先在「设置 → 模型服务」中启用语言模型。', 'Enable a language model in Settings → Model Providers to start.') }}</p>
              <p v-if="missing && language" role="status">{{ say('可以先设计，生成前需配置' + missing + '模型。', 'You can plan now. Before generating, set up models for ' + missing + '.') }}</p>
              <p v-if="replacing">{{ say('带做将切换到新方案，原有节点和剪辑都会保留。', 'Guidance switches to the new plan. Existing nodes and edits are kept.') }}</p>
              <p v-if="error" ref="errorMessage" role="alert">{{ error }}</p>
            </div>
            <footer>
              <small>{{ say('这一步只创建草稿。语言模型调用可能收费。', 'Drafts only. Language model fees may apply.') }}</small>
              <UiButton type="submit" size="sm" variant="default" class="guide-plan" :disabled="!canPlan">
                <LoaderCircle v-if="pending" class="spin" /><Sparkles v-else />
                {{ pending ? say('正在设计…', 'Planning…') : say('设计画布节点', 'Design nodes') }}
              </UiButton>
            </footer>
          </form>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </StudioPortal>
</template>

<style scoped>
.guide-shade { position: fixed; inset: 0; z-index: 10260; display: grid; grid-template-columns: minmax(0,1fr); place-items: center; padding: 14px; background: #07091088; backdrop-filter: blur(6px); -webkit-app-region: no-drag; }
/* Select menus are portalled to body. Reka copies this layer to the popper. */
:global(body:has(.guide-shade) [data-slot=select-content]) { z-index: 10261; max-width: calc(100vw - 28px); }
form.guide-composer.studio-home-portal[data-state] { --pad: clamp(14px, 4vw, 22px); display: flex; flex-direction: column; width: min(550px, 100%); max-height: calc(100dvh - 32px); min-width: 0; overflow: hidden; border: 1px solid var(--ui-stroke); background: var(--ui-surface); }
header, footer { display: flex; align-items: center; gap: 9px; padding: 14px var(--pad); }
header { padding-bottom: 4px; }
header > svg, .guide-composer .sample { color: var(--ui-accent-ink); }
h2 { flex: 1; font-size: 17px; font-weight: 600; }
.fields { display: grid; grid-template-columns: minmax(0,1fr); gap: 14px; min-height: 0; padding: 0 var(--pad) 18px; overflow: auto; }
p, small { color: var(--ui-muted); overflow-wrap: anywhere; }
[role=alert] { color: var(--app-danger); }
.idea { position: relative; }
textarea.guide-brief { display: block; width: 100%; height: 118px; max-height: 40dvh; line-height: 1.65; resize: vertical; }
.idea:has(.sample) textarea { padding-bottom: 34px; }
.sample { position: absolute; left: 4px; bottom: 4px; }
.modes, .options { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 8px; }
.modes button { padding-inline: 4px; font-weight: 500; }
.modes button[aria-pressed=true] { background: var(--app-accent-soft); color: var(--ui-accent-ink); box-shadow: inset 0 0 0 1px color-mix(in srgb,var(--ui-accent-ink) 35%,transparent); }
label { display: grid; grid-template-columns: minmax(0,1fr); gap: 5px; font-weight: 550; }
footer { border-top: 1px solid var(--ui-stroke); }
.guide-plan { min-width: 130px; }
small { flex: 1; font-size: 12px; line-height: 1.5; }
@media (max-width: 480px) {
  .modes button { flex-direction: column; height: auto; font-size: 12px; white-space: normal; }
  .options { grid-template-columns: 0.7fr 1fr 1fr; }
  .options :deep([data-native-select-trigger]) { gap: 2px; padding-inline: 6px; font-size: 12px; }
  footer { flex-wrap: wrap; justify-content: flex-end; }
  small { flex-basis: 120px; }
}
@media (prefers-reduced-motion: no-preference) {
  .spin { animation: turn .9s linear infinite; }
  @keyframes turn { to { transform: rotate(360deg); } }
}
</style>
