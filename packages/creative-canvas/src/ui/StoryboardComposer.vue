<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ArrowLeft, Check, FileText, Layers, LoaderCircle, Sparkles, Upload } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useCanvasHost } from '../host-ui'
import type { CanvasNode } from '../document'
import { splitScript } from '../storyboard'
import { planShots } from '../storyboard-ai'
import type { AskCanvasAI, ShotDraft } from '../storyboard-ai'
import { studioStarters } from '../studio-starters'
import type { StudioStarter } from '../studio-starters'

const props = defineProps<{
  modelValue: string
  notes: CanvasNode[]
  askAI: AskCanvasAI
  languageModel?: string
  fixedDurations: boolean
}>()
const emit = defineEmits<{
  'update:modelValue': [text: string]
  add: [shots: (string | ShotDraft)[]]
  assets: []
  import: []
}>()
const { ui: { UiButton, UiNativeSelect, UiTextarea } } = useCanvasHost()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const samples = computed(() => studioStarters(zh.value).slice(0, 3))
const lines = computed(() => splitScript(props.modelValue))
const manual = ref(false)
const count = ref(0)
const pending = ref(false)
const error = ref('')
const preview = ref<ShotDraft[]>([])
const sample = ref(false)
watch(manual, () => { error.value = '' })
function showSample (starter: StudioStarter) {
  sample.value = true
  preview.value = starter.shots.map(shot => ({
    title: shot.title, prompt: shot.action, motion: shot.motion,
    duration: props.fixedDurations ? 4 : shot.seconds,
  }))
}
async function plan () {
  if (!lines.value.length || pending.value) return
  if (manual.value) return emit('add', lines.value)
  pending.value = true
  error.value = ''
  sample.value = false
  try {
    preview.value = await planShots(props.askAI, props.modelValue.trim(), zh.value, { count: count.value, fixedDurations: props.fixedDurations })
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <section class="composer">
    <template v-if="!preview.length">
      <h2><Sparkles :size="21" />{{ say('想拍一个怎样的故事？', 'What story would you like to tell?') }}</h2>
      <p>{{ say('一句想法或一段剧本都可以。AI 会规划画面、运镜和时长，你可以先预览，再按需生成首帧图或视频。', 'Enter an idea or script. Preview the shots, camera moves and timing before choosing which images or videos to generate.') }}</p>
      <div class="brief" :aria-busy="pending">
        <div class="modes">
          <UiButton variant="ghost" size="xs" :disabled="pending" :aria-pressed="!manual" @click="manual = false"><Sparkles />{{ say('AI 拆镜', 'AI breakdown') }}</UiButton>
          <UiButton variant="ghost" size="xs" :disabled="pending" :aria-pressed="manual" @click="manual = true"><FileText />{{ say('逐行添加', 'One per line') }}</UiButton>
          <span class="grow" />
          <UiNativeSelect v-if="notes.length" as-child><select :disabled="pending" :aria-label="say('从画布便签读取', 'Use canvas note')" @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value)">
            <option disabled selected value="">{{ say('从便签读取', 'Use note') }}</option>
            <option v-for="note in notes" :key="note.id" :value="note.text">{{ note.title }}</option>
          </select></UiNativeSelect>
        </div>
        <UiTextarea as-child><textarea :value="modelValue" class="script" rows="4" maxlength="20000" :disabled="pending" :aria-label="say('分镜脚本', 'Shot script')"
          :placeholder="manual ? say('每行写一个镜头，空行会跳过。','One shot per line. Blank lines are skipped.') : say('例如，拍一支 15 秒的夏日短片，一列橘红色的慢车沿着海岸驶向远方……','A 15-second summer film about an orange train traveling along the coast…')"
          @input="emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)" @keydown.enter.exact.meta.prevent="!$event.isComposing && plan()" @keydown.enter.exact.ctrl.prevent="!$event.isComposing && plan()" /></UiTextarea>
        <div class="bar">
          <UiNativeSelect v-if="!manual" as-child><select :disabled="pending" :value="count" :aria-label="say('镜头数量', 'Shot count')" @change="count = Number(($event.target as HTMLSelectElement).value)">
            <option v-for="n in [0, 3, 4, 6, 8, 12]" :key="n" :value="n">{{ n ? say(n+' 个镜头', n+' shots') : say('自动分配镜头', 'Auto count') }}</option>
          </select></UiNativeSelect>
          <small v-if="!manual" :title="languageModel">{{ languageModel || say('需配置语言模型', 'Language model required') }}</small>
          <span class="grow" />
          <UiButton variant="default" size="sm" class="plan" :disabled="pending || !lines.length" @click="plan">
            <LoaderCircle v-if="pending" class="spin" /><Sparkles v-else-if="!manual" />
            {{ pending ? say('AI 拆镜中…', 'Planning…') : manual ? say('添加 '+lines.length+' 个镜头', 'Add '+lines.length+' shots') : say('生成分镜预览', 'Preview shots') }}
          </UiButton>
        </div>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
      <div class="alternatives">
        <UiButton size="sm" variant="ghost" :disabled="pending" @click="emit('assets')"><Layers />{{ say('从画布选择', 'From canvas') }}</UiButton>
        <UiButton size="sm" variant="ghost" :disabled="pending" @click="emit('import')"><Upload />{{ say('导入素材', 'Import media') }}</UiButton>
      </div>
      <h3>{{ say('看看分镜示例', 'Explore sample storyboards') }}</h3>
      <div class="examples">
        <UiButton v-for="item in samples" :key="item.id" variant="custom" class="example" :disabled="pending" @click="showSample(item)">
          <img :src="item.image" alt="" draggable="false">
          <span><strong>{{ item.title }}</strong><small>{{ item.genre }} · {{ say(item.shots.length+' 镜', item.shots.length+' shots') }}</small></span>
        </UiButton>
      </div>
    </template>
    <template v-else>
      <div class="bar">
        <UiButton size="icon-sm" variant="ghost" :aria-label="say('返回输入', 'Back to brief')" @click="preview = []"><ArrowLeft /></UiButton>
        <h2>{{ sample ? say('分镜示例', 'Sample storyboard') : say('分镜预览', 'Your storyboard') }}</h2>
        <small>{{ say(preview.length+' 镜', preview.length+' shots') }} · {{ preview.reduce((n, s) => n+s.duration, 0) }}s</small>
      </div>
      <p>{{ say('添加后可以逐镜修改或让 AI 润色。这里只创建草稿，图片和视频需要单独生成。', 'Add these drafts to edit or refine each shot with AI. Generate images and videos separately.') }}</p>
      <ol>
        <li v-for="(shot, i) in preview" :key="i">
          <b>{{ String(i + 1).padStart(2, '0') }}</b>
          <div><strong>{{ shot.title }}</strong><p>{{ shot.prompt }}</p><small>{{ shot.motion }} · {{ shot.duration }}s</small></div>
        </li>
      </ol>
      <div class="bar apply">
        <UiButton variant="ghost" size="sm" @click="preview = []">{{ say('返回修改', 'Back') }}</UiButton>
        <UiButton variant="default" size="sm" class="apply-shots" @click="emit('add', preview)"><Check />{{ say('添加 '+preview.length+' 个镜头', 'Add '+preview.length+' shots') }}</UiButton>
      </div>
    </template>
  </section>
</template>

<style scoped>
.composer { display: grid; min-width: 0; gap: 13px; }
h2, h3, p, ol { margin: 0; }
h2, .modes, .bar, .alternatives { display: flex; align-items: center; gap: 8px; }
h2 { font-size: 22px; font-weight: 600; letter-spacing: .01em; }
h2 svg, .modes [aria-pressed=true], b { color: var(--ui-accent-ink); }
h3 { margin-top: 12px; font-size: 13px; font-weight: 550; }
p, small { color: var(--ui-muted); line-height: 1.7; font-size: 13px; overflow-wrap: anywhere; }
p[role=alert] { color: var(--app-danger); }
small { font-size: 12px; }
.brief { display: grid; min-width: 0; margin-top: 6px; padding: 12px; gap: 7px; border-radius: 14px; background: var(--ui-surface); border: 1px solid var(--ui-stroke); box-shadow: 0 3px 12px #12152506; }
.brief:focus-within { border-color: var(--studio-accent-border); }
.modes, .bar { flex-wrap: wrap; gap: 6px; }
.modes [aria-pressed=true] { background: var(--app-accent-soft); }
.brief textarea.script { width: 100%; min-height: 108px; background: transparent; box-shadow: none; outline: none; border: 0; resize: vertical; line-height: 1.8; padding: 8px; font-size: 14px; }
.grow { flex: 1; }
.bar small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; max-width: 35%; }
.brief :deep([data-native-select-trigger]) { max-width: 180px; height: 30px; }
.alternatives { justify-content: center; color: var(--ui-muted); }
.examples { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: 12px; }
.example { display: flex; position: relative; text-align: left; border: 0; border-radius: 9px; overflow: hidden; height: clamp(90px, 14vh, 146px); cursor: pointer; padding: 0; }
.example img, .example span { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.example span { display: flex; flex-direction: column; justify-content: end; padding: 12px; background: linear-gradient(transparent 15%, #080912c9); }
.example strong, .example small { color: white; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.example:hover { outline: 2px solid var(--ui-accent-ink); outline-offset: 2px; }
ol { display: grid; padding: 0; gap: 9px; list-style: none; }
li { display: flex; gap: 14px; padding: 14px; background: var(--ui-surface); border: 1px solid var(--ui-stroke); border-radius: 10px; }
li b { font: 13px/20px var(--studio-mono); }
li p { margin: 4px 0; color: var(--ui-ink); }
.apply { position: sticky; bottom: 0; justify-content: end; padding-block: 10px; background: var(--ui-canvas); }
.spin { animation: rotate 1s linear infinite; }
@keyframes rotate { to { transform: rotate(360deg); } }
@container storyboard (max-width: 520px) { .examples { gap: 5px; } .example span { padding: 6px; } .bar small { max-width: 20%; } }
</style>
