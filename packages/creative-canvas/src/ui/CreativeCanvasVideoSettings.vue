<script setup lang="ts">
import { computed, inject, reactive, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  OPENAI_VIDEO_DURATIONS, VIDEO_INPUT_MODES,
  VIDEO_MIN_DURATION,
  VIDEO_RATIOS,
  VIDEO_RESOLUTIONS,
  maxVideoReferenceImages,
  maxVideoDuration,
  maxVideoReferenceVideos,
  supportsOmniReferenceTaskType,
  videoModelIssue, videoDraftRepair,
  videoModelsForInput,
  normalizeVideoSettings
} from '../contracts/creative-canvas-video'
import type { CanvasVideoSettings } from '../contracts/creative-canvas-video'
import type { CanvasNode } from '../document'
import { failureCause } from '../generation-recovery'
import StudioTaskRecovery from './StudioTaskRecovery.vue'
import { recoveryKey } from './studio-recovery'
import { useCanvasHost } from '../host-ui'
import type { StudioModelOption } from './image-studio-utils'

interface VideoForm {
  projectId: string
  nodeId: string
  sourceId: string
  lastFrameId: string
  referenceIds: string[]
  videoReferenceIds: string[]
  prompt: string
  model: string
  settings: CanvasVideoSettings
}

type VideoDraft = Omit<VideoForm, 'settings'> & {
  settings: Omit<CanvasVideoSettings, 'duration' | 'seed'> & {
    duration: number | ''
    seed: number | ''
  }
}

const props = defineProps<{
  form: VideoForm
  nodes: CanvasNode[]
  motionReferences?: Array<{ id: string; title: string; src?: string }>
  referenceVideos?: Array<{ id: string; title: string; src?: string; status?: string; providerId?: string }>
  models: StudioModelOption[]
  busy: boolean
  error?: string
}>()
const emit = defineEmits<{
  (event: 'save', form: VideoForm): void
  (event: 'submit', form: VideoForm): void
  (event: 'close'): void
}>()

const { locale } = useI18n()
const recovery = inject(recoveryKey, null)
const { ui: { UiButton, UiCollapsible, UiCollapsibleContent, UiCollapsibleTrigger, UiInput, UiNativeSelect, UiRadio, UiTextarea } } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const titleId = useId()
const modeHelpId = useId()
const motionReferencesId = useId()
const motionReferencesOpen = ref(false)
const MAX_SEED = 0xffffffff
const MAX_VIDEO_PROMPT_LENGTH = 2_000

const draft = reactive<VideoDraft>({
  ...props.form,
  referenceIds: [...new Set(props.form.referenceIds)],
  videoReferenceIds: [...new Set(props.form.videoReferenceIds)],
  settings: { ...props.form.settings, seed: props.form.settings.seed ?? '' }
})

watch(() => props.form.sourceId, (id, previous) => {
  if (id || draft.sourceId === previous) draft.sourceId = id
})
watch(() => props.form.lastFrameId, (id, previous) => {
  if (id || draft.lastFrameId === previous) draft.lastFrameId = id
})
watch(() => [...props.form.referenceIds], (ids, previous) => {
  const added = ids.filter(id => !previous.includes(id))
  const kept = draft.referenceIds.filter(id => ids.includes(id) || !previous.includes(id))
  draft.referenceIds = [...new Set([...kept, ...added])]
})

const modeCopy = computed(() => ({
  text: {
    label: say('纯文本', 'Text'),
    help: say('用动作提示词描述镜头，无需图片。', 'Describe the shot in the action prompt. This mode uses no images.')
  },
  frames: {
    label: say('关键帧', 'Keyframes'),
    help: say('用首帧和可选的尾帧控制画面，不混用参考图。', 'Use a first frame and an optional last frame. Add reference images in a separate request.')
  },
  references: {
    label: say('参考图', 'References'),
    help: say('按顺序添加主体、场景或风格参考图，不设置首尾帧。', 'Add ordered references for subjects, scenes, or styles. Use a separate request for keyframes.')
  },
  'video-references': {
    label: say('参考视频', 'Video references'),
    help: say('可将已完成的视频与参考图组合为模型输入；首尾帧仍使用独立模式。', 'Combine completed videos and reference images as model inputs. Use a separate mode for keyframes.')
  }
}))
const frameFields = computed(() => [
  { field: 'sourceId' as const, label: say('首帧', 'First frame'), empty: say('选择图片', 'Select an image') },
  { field: 'lastFrameId' as const, label: say('尾帧（可选）', 'Last frame (optional)'), empty: say('无尾帧', 'No last frame') }
])

const images = computed(() => props.nodes.filter(node => node.kind === 'image'))
const imageById = computed(() => new Map(images.value.map(node => [node.id, node])))
const canUseLastFrame = computed(() => videoModelsForInput(props.models, 'frames', true).length > 0)
watch(() => props.models, models => {
  if (draft.settings.mode === 'text' && !videoModelsForInput(models, 'text').length &&
      videoModelsForInput(models, 'frames').length) draft.settings.mode = 'frames'
}, { immediate: true })
const compatibleModels = computed(() => {
  const matches = videoModelsForInput(props.models, draft.settings.mode, Boolean(draft.lastFrameId))
  if (draft.settings.mode !== 'video-references' || !draft.videoReferenceIds.length) return matches
  const providers = new Set(props.referenceVideos?.filter(video => draft.videoReferenceIds.includes(video.id)).map(video => video.providerId))
  return matches.filter(option => !providers.size || (providers.size === 1 && providers.has(option.providerId)))
})
watch(compatibleModels, options => {
  if (!options.some(option => option.value === draft.model)) draft.model = options[0]?.value ?? ''
}, { immediate: true })
const selectedModel = computed(() => compatibleModels.value.find(option => option.value === draft.model))
const videoAdapter = computed(() => selectedModel.value?.videoAdapter)
const usesOpenAiVideo = computed(() => videoAdapter.value === 'openai-compatible')
const usesArkVideo = computed(() => !videoAdapter.value || videoAdapter.value === 'ark')
const usesHappyWanVideo = computed(() => videoAdapter.value === 'maaswan-happywan')
const supportsSeed = computed(() => !usesOpenAiVideo.value && !usesHappyWanVideo.value)
const imageReferenceLimit = computed(() => maxVideoReferenceImages(selectedModel.value?.model ?? ''))
const videoReferenceLimit = computed(() => maxVideoReferenceVideos(selectedModel.value?.model ?? ''))
const durationLimit = computed(() => maxVideoDuration(selectedModel.value?.model ?? '', videoAdapter.value))
const supportsOmniTaskType = computed(() => usesArkVideo.value && supportsOmniReferenceTaskType(selectedModel.value?.model ?? ''))
const referenceTaskType = computed({
  get: () => draft.settings.referenceTaskType ?? 'auto',
  set: (value: NonNullable<CanvasVideoSettings['referenceTaskType']>) => {
    draft.settings.referenceTaskType = value
    if (value === 'edit') draft.settings.duration = -1
    if (value === 'edit' || value === 'extend') draft.settings.ratio = 'adaptive'
  }
})
const durationChoices = computed(() => usesOpenAiVideo.value ? OPENAI_VIDEO_DURATIONS :
  Array.from({ length: durationLimit.value - VIDEO_MIN_DURATION + 1 }, (_, index) => index + VIDEO_MIN_DURATION))
const referenceToAdd = ref('')
const unusedImages = computed(() => images.value.filter(node => !draft.referenceIds.includes(node.id)))
const canPickReference = computed(() => draft.referenceIds.length < imageReferenceLimit.value && unusedImages.value.length > 0)
const canAddReference = computed(() => canPickReference.value && unusedImages.value.some(node => node.id === referenceToAdd.value))
const videoReferenceToAdd = ref('')
const compatibleVideoReferences = computed(() => (props.referenceVideos ?? []).filter(item => item.providerId === selectedModel.value?.providerId))
const availableVideoReferences = computed(() => compatibleVideoReferences.value.filter(item => !draft.videoReferenceIds.includes(item.id)))
const canAddVideoReference = computed(() => Boolean(selectedModel.value?.videoReferenceInput && availableVideoReferences.value.some(item => item.id === videoReferenceToAdd.value) && draft.videoReferenceIds.length < videoReferenceLimit.value))
const modelIsEndpoint = computed(() => /^ep-/i.test(selectedModel.value?.model ?? ''))
const showNativeAudio = computed(() => usesHappyWanVideo.value ||
  (usesArkVideo.value && (modelIsEndpoint.value || /seedance[-_. ](?:1[-_.]5|2)(?:[-_. ]|$)/i.test(selectedModel.value?.model ?? ''))))

watch(usesOpenAiVideo, (enabled) => {
  if (!enabled) return
  if (!OPENAI_VIDEO_DURATIONS.some(duration => duration === draft.settings.duration)) draft.settings.duration = OPENAI_VIDEO_DURATIONS[0]
  if (draft.settings.ratio !== '16:9' && draft.settings.ratio !== '9:16') draft.settings.ratio = undefined
  if (draft.settings.resolution !== '720p') draft.settings.resolution = undefined
}, { immediate: true })

const validDuration = computed(() => {
  const duration = draft.settings.duration
  if (duration === -1) return supportsOmniTaskType.value
  return duration !== '' && durationChoices.value.some(choice => choice === duration)
})
const validSeed = computed(() => {
  const seed = draft.settings.seed
  return !supportsSeed.value || seed === '' || (Number.isInteger(seed) && seed >= -1 && seed <= MAX_SEED)
})
const ratioOptions = computed(() => supportsOmniTaskType.value && ['edit', 'extend'].includes(referenceTaskType.value)
  ? VIDEO_RATIOS.filter(ratio => ratio === 'adaptive')
  : VIDEO_RATIOS.filter(ratio => !usesOpenAiVideo.value || ratio === '16:9' || ratio === '9:16'))
const settings = computed(() => normalizeVideoSettings({
  ...draft.settings,
  referenceTaskType: draft.settings.mode === 'video-references' && supportsOmniTaskType.value ? referenceTaskType.value : undefined,
  seed: !supportsSeed.value || draft.settings.seed === '' ? undefined : draft.settings.seed,
  generateAudio: showNativeAudio.value ? draft.settings.generateAudio : undefined
}))

const settingsIssue = computed(() => {
  if (!validDuration.value) {
    return usesOpenAiVideo.value ? say('请选择 4、8 或 12 秒。', 'Choose 4, 8 or 12 seconds.')
      : say(`请选择 ${VIDEO_MIN_DURATION} 至 ${durationLimit.value} 秒的时长。`, `Choose a duration from ${VIDEO_MIN_DURATION} to ${durationLimit.value} seconds.`)
  }
  if (!validSeed.value) return say(`种子须为空或为 −1 至 ${MAX_SEED} 之间的整数。`, `Leave the seed blank or enter a whole number from −1 to ${MAX_SEED}.`)
  if ((draft.settings.mode === 'references' || draft.settings.mode === 'video-references') && draft.referenceIds.length > imageReferenceLimit.value) {
    return say(`所选模型最多支持 ${imageReferenceLimit.value} 张参考图。`, `The selected model accepts up to ${imageReferenceLimit.value} reference images.`)
  }
  if (draft.settings.mode === 'video-references' && (!draft.videoReferenceIds.length || draft.videoReferenceIds.length > videoReferenceLimit.value ||
      draft.videoReferenceIds.some(id => !compatibleVideoReferences.value.some(video => video.id === id)))) {
    return say('请添加一个或多个可用的视频参考。', 'Add one or more available video references.')
  }
  if (!settings.value) return say('请检查镜头参数。', 'Check the shot settings.')
  return ''
})
const contract = computed(() => settings.value && ({
  ...settings.value, hasLastFrame: draft.settings.mode === 'frames' && Boolean(draft.lastFrameId),
  referenceImageCount: ['references', 'video-references'].includes(draft.settings.mode) ? draft.referenceIds.length : 0,
  referenceVideoCount: draft.settings.mode === 'video-references' ? draft.videoReferenceIds.length : 0,
  supportsVideoReferenceInput: selectedModel.value?.videoReferenceInput,
  videoAdapter: videoAdapter.value,
}))
const repair = computed(() => selectedModel.value && contract.value && videoDraftRepair(selectedModel.value.model, contract.value))
function repairDraft () {
  if (!repair.value || props.busy) return
  const patch = repair.value
  Object.assign(draft.settings, patch)
  if ('seed' in patch) draft.settings.seed = ''
}
const submitIssue = computed(() => {
  if (!props.models.length) return say('请在「设置 → 模型服务」中启用视频模型。', 'Enable a video model in Settings → Model Providers.')
  if (!compatibleModels.value.length) return say('没有模型支持当前视频输入，请切换输入方式或调整素材。', 'No model supports these video inputs. Change the input mode or assets.')
  if (!selectedModel.value) return say('请选择视频模型。', 'Choose a video model.')
  if (draft.settings.mode === 'video-references' && !selectedModel.value.videoReferenceInput) return say('所选模型未启用视频参考输入。', 'Video-reference input is not enabled for the selected model.')
  const compatibility = contract.value && videoModelIssue(selectedModel.value.model, contract.value)
  if (compatibility) return say(`所选模型不支持这组参数。${compatibility}`, compatibility)
  const prompt = draft.prompt.trim()
  if (!prompt) return say('请填写动作提示词。', 'Enter an action prompt.')
  const motion = settings.value?.motion
  const requestPrompt = motion ? `${prompt}\nCamera: ${motion}` : prompt
  if (Array.from(requestPrompt).length > MAX_VIDEO_PROMPT_LENGTH) {
    return say('请缩短动作提示词或运镜描述后再生成。', 'Shorten the action prompt or camera motion before generating.')
  }
  if (draft.settings.mode === 'frames') {
    if (!imageById.value.has(draft.sourceId)) return say('请选择首帧图片。', 'Choose a first-frame image.')
    if (draft.lastFrameId && !imageById.value.has(draft.lastFrameId)) return say('请选择可用的尾帧图片，或清除尾帧。', 'Choose an available last frame or clear the selection.')
  }
  if (draft.settings.mode === 'references') {
    if (!draft.referenceIds.length) return say('请添加至少一张参考图。', 'Add at least one reference image.')
    if (draft.referenceIds.some(id => !imageById.value.has(id))) return say('请移除不可用的参考图。', 'Remove unavailable reference images.')
  }
  const inputIds = draft.settings.mode === 'frames' ? [draft.sourceId, draft.lastFrameId].filter(Boolean)
    : draft.settings.mode === 'references' || draft.settings.mode === 'video-references' ? draft.referenceIds : []
  if (inputIds.some(id => {
    const image = imageById.value.get(id)
    return !image?.src && !image?.assetId
  })) return say('图片尚未生成，可先保存镜头草稿。', 'An input image is not generated yet. You can save the shot draft.')
  return ''
})

function addReference () {
  if (!canAddReference.value) return
  draft.referenceIds.push(referenceToAdd.value)
  referenceToAdd.value = ''
}

function addVideoReference () {
  if (!canAddVideoReference.value) return
  draft.videoReferenceIds.push(videoReferenceToAdd.value)
  videoReferenceToAdd.value = ''
}

function moveReference (index: number, offset: number) {
  const target = index + offset
  if (target < 0 || target >= draft.referenceIds.length) return
  const [id] = draft.referenceIds.splice(index, 1)
  draft.referenceIds.splice(target, 0, id)
}

function emitForm (event: 'save' | 'submit') {
  if (props.busy || !settings.value || settingsIssue.value || (event === 'submit' && submitIssue.value)) return
  const videoSettings = settings.value
  const form: VideoForm = {
    projectId: draft.projectId,
    nodeId: draft.nodeId,
    sourceId: videoSettings.mode === 'frames' ? draft.sourceId : '',
    lastFrameId: videoSettings.mode === 'frames' ? draft.lastFrameId : '',
    referenceIds: videoSettings.mode === 'references' || videoSettings.mode === 'video-references' ? [...draft.referenceIds] : [],
    videoReferenceIds: videoSettings.mode === 'video-references' ? [...new Set(draft.videoReferenceIds)] : [],
    prompt: draft.prompt.trim(),
    model: draft.model,
    settings: { ...videoSettings }
  }
  if (event === 'save') emit('save', form)
  else emit('submit', form)
}
</script>

<template>
  <form class="video-settings" :aria-labelledby="titleId" :aria-busy="busy" @submit.prevent>
    <header class="settings-header">
      <h2 :id="titleId">{{ say('镜头参数', 'Shot settings') }}</h2>
      <UiButton type="button" variant="ghost" size="icon-xs" :aria-label="say('关闭', 'Close')" @click="emit('close')">×</UiButton>
    </header>

    <fieldset class="settings-fields" :disabled="busy">
      <fieldset class="mode-field" :aria-describedby="modeHelpId">
        <legend>{{ say('输入模式', 'Input mode') }}</legend>
        <div class="mode-options">
          <label v-for="mode in VIDEO_INPUT_MODES" :key="mode">
            <UiRadio as-child><input v-model="draft.settings.mode" type="radio" :name="`${titleId}-mode`" :value="mode"
              :disabled="!!models.length && !videoModelsForInput(models, mode).length"></UiRadio>
            {{ modeCopy[mode].label }}
          </label>
        </div>
        <p :id="modeHelpId" class="field-hint" aria-live="polite">{{ modeCopy[draft.settings.mode].help }}</p>
      </fieldset>

      <div v-if="draft.settings.mode === 'frames'" class="field-pair">
        <div v-for="frame in frameFields" :key="frame.field" class="frame-field">
          <label class="field">
            <span>{{ frame.label }}</span>
            <UiNativeSelect as-child><select v-model="draft[frame.field]" :disabled="frame.field === 'lastFrameId' && !canUseLastFrame && !draft.lastFrameId">
              <option value="">{{ frame.empty }}</option>
              <option v-if="draft[frame.field] && !imageById.has(draft[frame.field])" :value="draft[frame.field]" disabled>
                {{ say('图片不可用', 'Image unavailable') }}
              </option>
              <option v-for="image in images" :key="image.id" :value="image.id" :disabled="frame.field === 'lastFrameId' && !canUseLastFrame">{{ image.title }}</option>
            </select></UiNativeSelect>
          </label>
          <img v-if="imageById.get(draft[frame.field])?.src" class="frame-preview" :src="imageById.get(draft[frame.field])?.src" alt="" decoding="async">
          <p v-else-if="draft[frame.field]" class="field-hint">{{ say('暂无预览', 'Preview unavailable') }}</p>
        </div>
        <p v-if="!images.length" class="field-hint full-width">{{ say('请先在画布中添加图片节点。', 'Add image nodes to the canvas first.') }}</p>
      </div>

      <div v-if="draft.settings.mode === 'references' || draft.settings.mode === 'video-references'" class="reference-picker">
        <div class="reference-add">
          <label class="field">
            <span>{{ say('参考图', 'Reference images') }} ({{ draft.referenceIds.length }}/{{ imageReferenceLimit }})</span>
            <UiNativeSelect as-child><select v-model="referenceToAdd" :disabled="!canPickReference">
              <option value="" disabled>{{ say('选择图片', 'Select an image') }}</option>
              <option v-for="image in unusedImages" :key="image.id" :value="image.id">{{ image.title }}</option>
            </select></UiNativeSelect>
          </label>
          <UiButton type="button" variant="secondary" size="sm" :disabled="!canAddReference" @click="addReference">{{ say('添加', 'Add') }}</UiButton>
        </div>
        <p v-if="!images.length" class="field-hint">{{ say('请先在画布中添加图片节点。', 'Add image nodes to the canvas first.') }}</p>
        <ol v-if="draft.referenceIds.length" class="reference-list" role="list" :aria-label="say('参考图顺序', 'Reference image order')">
          <li v-for="(id, index) in draft.referenceIds" :key="id" class="reference-item">
            <span class="reference-number">{{ index + 1 }}</span>
            <img v-if="imageById.get(id)?.src" :src="imageById.get(id)?.src" alt="" class="reference-preview" loading="lazy" decoding="async">
            <span class="reference-title">{{ imageById.get(id)?.title ?? say('图片不可用', 'Image unavailable') }}</span>
            <div class="reference-actions">
              <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === 0"
                :aria-label="say(`上移参考图 ${index + 1}`, `Move reference ${index + 1} up`)" @click="moveReference(index, -1)">↑</UiButton>
              <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === draft.referenceIds.length - 1"
                :aria-label="say(`下移参考图 ${index + 1}`, `Move reference ${index + 1} down`)" @click="moveReference(index, 1)">↓</UiButton>
              <UiButton type="button" variant="ghost" size="icon-xs"
                :aria-label="say(`移除参考图 ${index + 1}`, `Remove reference ${index + 1}`)" @click="draft.referenceIds.splice(index, 1)">×</UiButton>
            </div>
          </li>
        </ol>
      </div>

      <div v-if="draft.settings.mode === 'video-references'" class="reference-picker video-reference-picker">
        <div class="reference-add">
          <label class="field">
            <span>{{ say('模型视频参考', 'Model video references') }} ({{ draft.videoReferenceIds.length }}/{{ videoReferenceLimit }})</span>
            <UiNativeSelect as-child><select v-model="videoReferenceToAdd" :disabled="!canAddVideoReference && !availableVideoReferences.length">
              <option value="" disabled>{{ availableVideoReferences.length ? say('选择已完成视频', 'Select a completed video') : say('暂无可用的同供应商成片', 'No completed same-provider videos') }}</option>
              <option v-for="video in availableVideoReferences" :key="video.id" :value="video.id">{{ video.title }}</option>
            </select></UiNativeSelect>
          </label>
          <UiButton type="button" variant="secondary" size="sm" :disabled="!canAddVideoReference" @click="addVideoReference">{{ say('添加', 'Add') }}</UiButton>
        </div>
        <p class="field-hint">{{ say('只上传当前模型支持的视频参考；导演台本地 WebM 仅用作运镜预览，不会上传。', 'Only supported provider video assets are sent as model references. Local director WebM remains preview-only.') }}</p>
        <ol v-if="draft.videoReferenceIds.length" class="reference-list" role="list" :aria-label="say('视频参考顺序', 'Video reference order')">
          <li v-for="(id, index) in draft.videoReferenceIds" :key="id" class="reference-item">
            <span class="reference-number">{{ index + 1 }}</span>
            <span class="reference-title">{{ referenceVideos?.find(video => video.id === id)?.title ?? say('视频不可用', 'Video unavailable') }}</span>
            <div class="reference-actions">
              <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === 0" :aria-label="say(`上移视频参考 ${index + 1}`, `Move video reference ${index + 1} up`)" @click="draft.videoReferenceIds.splice(index, 1); draft.videoReferenceIds.splice(index - 1, 0, id)">↑</UiButton>
              <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === draft.videoReferenceIds.length - 1" :aria-label="say(`下移视频参考 ${index + 1}`, `Move video reference ${index + 1} down`)" @click="draft.videoReferenceIds.splice(index, 1); draft.videoReferenceIds.splice(index + 1, 0, id)">↓</UiButton>
              <UiButton type="button" variant="ghost" size="icon-xs" :aria-label="say(`移除视频参考 ${index + 1}`, `Remove video reference ${index + 1}`)" @click="draft.videoReferenceIds.splice(index, 1)">×</UiButton>
            </div>
          </li>
        </ol>
      </div>

      <label class="field">
        <span>{{ say('动作提示词', 'Action prompt') }}</span>
        <UiTextarea as-child><textarea v-model="draft.prompt" rows="3" :maxlength="MAX_VIDEO_PROMPT_LENGTH"
          :placeholder="say('描述主体和发生的动作', 'Describe the subject and what happens')" />
        </UiTextarea>
      </label>
      <label class="field">
        <span>{{ say('运镜（可选）', 'Camera motion (optional)') }}</span>
        <UiTextarea as-child><textarea v-model="draft.settings.motion" rows="2" maxlength="300"
          :placeholder="say('例如：镜头缓慢向前推进', 'Example: slow dolly in')" />
        </UiTextarea>
      </label>

      <UiCollapsible v-if="motionReferences?.length" v-model:open="motionReferencesOpen" class="motion-reference-section">
        <UiCollapsibleTrigger :id="motionReferencesId" class="motion-reference-trigger">{{ say(`运镜参考（${motionReferences.length}）`, `Motion references (${motionReferences.length})`) }}</UiCollapsibleTrigger>
        <UiCollapsibleContent>
          <p class="field-hint">{{ say('仅供构图与镜头运动参考，不会上传到生成模型。', 'For composition and camera-motion guidance only; these clips are not uploaded to the generation model.') }}</p>
          <ul class="motion-reference-list" :aria-labelledby="motionReferencesId">
            <li v-for="reference in motionReferences" :key="reference.id" class="motion-reference-item">
              <video v-if="motionReferencesOpen && reference.src" :src="reference.src" controls playsinline preload="metadata"
                :aria-label="say(`运镜参考：${reference.title}`, `Motion reference: ${reference.title}`)" />
              <p v-else-if="!reference.src" class="field-hint">{{ say('预览暂不可用', 'Preview unavailable') }}</p>
              <span class="motion-reference-title">{{ reference.title }}</span>
            </li>
          </ul>
        </UiCollapsibleContent>
      </UiCollapsible>

      <label class="field">
        <span>{{ say('模型', 'Model') }}</span>
        <UiNativeSelect as-child><select v-model="draft.model" :disabled="!compatibleModels.length">
          <option v-if="!compatibleModels.length" value="">{{ say('无可用模型', 'No available models') }}</option>
          <option v-for="option in compatibleModels" :key="option.value" :value="option.value">{{ option.label }}</option>
        </select></UiNativeSelect>
      </label>
      <div class="field-pair">
        <label class="field">
          <span>{{ say('宽高比', 'Aspect ratio') }}</span>
          <UiNativeSelect as-child><select v-model="draft.settings.ratio">
            <option :value="undefined">{{ say('模型默认', 'Model default') }}</option>
            <option v-for="ratio in ratioOptions" :key="ratio" :value="ratio">{{ ratio === 'adaptive' ? say('自适应', 'Adaptive') : ratio }}</option>
          </select></UiNativeSelect>
        </label>
        <label class="field">
          <span>{{ say('分辨率', 'Resolution') }}</span>
          <UiNativeSelect as-child><select v-model="draft.settings.resolution">
            <option :value="undefined">{{ say('模型默认', 'Model default') }}</option>
            <option v-for="resolution in VIDEO_RESOLUTIONS" :key="resolution" :value="resolution" :disabled="usesOpenAiVideo && resolution !== '720p'">{{ resolution }}</option>
          </select></UiNativeSelect>
        </label>
        <label class="field">
          <span>{{ say('时长（秒）', 'Duration (s)') }}</span>
          <UiNativeSelect as-child><select v-model.number="draft.settings.duration" :aria-invalid="!validDuration">
            <option v-if="draft.settings.mode === 'video-references' && supportsOmniTaskType" :value="-1">{{ say('自动匹配参考', 'Auto / match reference') }}</option>
            <option v-for="duration in durationChoices" :key="duration" :value="duration">{{ duration }}s</option>
          </select></UiNativeSelect>
        </label>
        <label v-if="draft.settings.mode === 'video-references' && supportsOmniTaskType" class="field">
          <span>{{ say('参考视频任务', 'Reference-video task') }}</span>
          <UiNativeSelect as-child><select v-model="referenceTaskType" :disabled="!selectedModel?.videoReferenceInput">
            <option value="auto">{{ say('自动识别', 'Automatic') }}</option>
            <option value="reference">{{ say('参考生成', 'Generate from references') }}</option>
            <option value="edit">{{ say('编辑原视频', 'Edit source video') }}</option>
            <option value="extend">{{ say('续写原视频', 'Extend source video') }}</option>
          </select></UiNativeSelect>
        </label>
        <label v-if="supportsSeed" class="field">
          <span>{{ say('随机种子', 'Seed') }}</span>
          <UiInput as-child><input v-model.number="draft.settings.seed" type="number" step="1" min="-1" :max="MAX_SEED" :aria-invalid="!validSeed" :placeholder="say('模型默认', 'Model default')"></UiInput>
        </label>
      </div>
      <label v-if="showNativeAudio" class="field">
        <span>{{ say('原生音频', 'Native audio') }}</span>
        <UiNativeSelect as-child><select v-model="draft.settings.generateAudio">
          <option :value="undefined">{{ say('模型默认', 'Model default') }}</option>
          <option :value="true">{{ say('生成音频', 'Generate audio') }}</option>
          <option :value="false">{{ say('静音视频', 'Silent video') }}</option>
        </select></UiNativeSelect>
        <span v-if="modelIsEndpoint" class="field-hint">{{ say('此选项取决于接入点所用模型是否支持原生音频。', 'Native audio availability depends on the model behind this endpoint.') }}</span>
      </label>
    </fieldset>

    <StudioTaskRecovery v-if="error && ['credentials', 'permission', 'model'].includes(failureCause(error))"
      kind="video" :provider-id="selectedModel?.providerId" :error="error" :disabled="busy" />
    <p v-else-if="error" class="settings-error" role="alert">{{ error }}</p>
    <p v-if="settingsIssue || submitIssue" class="field-hint" role="status">{{ settingsIssue || submitIssue }}
      <UiButton v-if="repair" class="fix-video-draft" type="button" size="xs" variant="secondary" :disabled="busy" @click="repairDraft">{{ say('修正草稿参数', 'Fix draft settings') }}</UiButton>
      <UiButton v-else-if="!models.length && recovery" type="button" size="xs" variant="ghost" @click="recovery.openSettings()">{{ say('检查模型服务', 'Model providers') }}</UiButton>
    </p>
    <footer class="settings-actions">
      <UiButton type="button" variant="secondary" size="sm" :disabled="busy || !!settingsIssue" @click="emitForm('save')">{{ say('保存草稿', 'Save draft') }}</UiButton>
      <UiButton type="button" variant="default" size="sm" :disabled="busy || !!settingsIssue || !!submitIssue" @click="emitForm('submit')">
        {{ busy ? say('正在生成…', 'Generating…') : say('生成镜头', 'Generate shot') }}
      </UiButton>
    </footer>
  </form>
</template>

<style scoped>
.video-settings { display: grid; gap: 14px; min-width: 0; padding: 16px; }
.settings-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.settings-header h2 { margin: 0; font-size: 1rem; font-weight: 600; }
.video-settings fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.settings-fields, .reference-picker { display: grid; gap: 12px; }
.mode-field legend { margin-bottom: 4px; }
.mode-options { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 4px; }
.mode-options label {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 6px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-sm);
  font-size: .8125rem;
}
.mode-options label:has(:checked) { border-color: var(--ui-accent-ink); background: var(--ui-field); }
.mode-options input { margin: 0; accent-color: var(--ui-accent-ink); }
.field-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.full-width { grid-column: 1 / -1; }
.frame-field { display: grid; grid-template-rows: subgrid; grid-row: span 2; }
.field { display: grid; align-content: start; gap: 4px; min-width: 0; }
.field :is(select, textarea, input), .field :deep([data-native-select-trigger]) {
  width: 100%;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: var(--ui-field);
  color: var(--ui-ink);
  font: inherit;
}
.video-settings :is(input, select, textarea):focus-visible, .video-settings :deep([data-native-select-trigger]:focus-visible) { outline: 2px solid var(--ui-focus); outline-offset: 1px; }
.field [aria-invalid='true'] { border-color: var(--ui-danger); }
.field textarea { resize: vertical; }
.frame-preview { width: 100%; aspect-ratio: 4 / 3; object-fit: contain; border-radius: var(--ui-radius-sm); background: var(--ui-field); }
.field-hint, .settings-error { margin: 0; overflow-wrap: anywhere; font-size: .8125rem; color: var(--ui-muted); }
.settings-error { color: var(--ui-danger); }
.reference-add { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: 6px; }
.reference-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.reference-item {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px 6px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-sm);
}
.reference-number { color: var(--ui-muted); font-variant-numeric: tabular-nums; }
.reference-preview { width: 36px; height: 32px; object-fit: cover; border-radius: var(--ui-radius-sm); }
.reference-title { flex: 1 1 48px; min-width: 0; overflow-wrap: anywhere; }
.reference-actions, .settings-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.settings-actions { justify-content: flex-end; gap: 6px; }
.motion-reference-section { display: grid; gap: 8px; padding: 8px; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-sm); }
.motion-reference-trigger { justify-self: start; padding: 0; border: 0; color: inherit; background: transparent; font: inherit; font-weight: 500; text-align: left; cursor: pointer; }
.motion-reference-list { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.motion-reference-item { display: grid; gap: 4px; min-width: 0; }
.motion-reference-item video { width: 100%; max-height: 200px; border-radius: var(--ui-radius-sm); background: var(--ui-field); }
.motion-reference-title { overflow-wrap: anywhere; }
</style>
