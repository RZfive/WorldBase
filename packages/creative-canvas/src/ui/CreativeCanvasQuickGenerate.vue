<script setup lang="ts">
import { computed, inject, nextTick, onDeactivated, reactive, ref, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUpRight, AudioLines, Film, Image, ImagePlus, Plus, Sparkles, Video } from '@lucide/vue'
import { studioStarters } from '../studio-starters'
import { defaultStudioSpeechVoice, normalizeStudioSpeechVoice, STUDIO_SPEECH_TEXT_LIMIT, STUDIO_SPEECH_VOICES } from '../contracts/creative-canvas-audio'
import type { StudioSpeechVoice } from '../contracts/creative-canvas-audio'
import type { QuickMediaDraft, QuickMediaPreview, QuickMediaReference } from '../contracts/creative-canvas-quick-generate'
import {
  OPENAI_VIDEO_DURATIONS, VIDEO_MIN_DURATION, VIDEO_RATIOS, VIDEO_RESOLUTIONS,
  maxVideoDuration, maxVideoReferenceImages, normalizeVideoSettings, videoDraftRepair, videoModelIssue, videoModelsForInput,
} from '../contracts/creative-canvas-video'
import type { CanvasVideoSettings } from '../contracts/creative-canvas-video'
import type { ImageStudioImageQuality, ImageStudioOutputFormat } from '../contracts/image-studio-types'
import { MAX_STUDIO_INPUT_IMAGES } from '../contracts/image-studio-types'
import { useCanvasHost } from '../host-ui'
import { failureCause } from '../generation-recovery'
import StudioTaskRecovery from './StudioTaskRecovery.vue'
import { recoveryKey } from './studio-recovery'
import { imageFormOptions } from './studio-auto-repair'
import { RATIO_PRESETS } from './image-studio-utils'
import type { StudioModelOption } from './image-studio-utils'

type MediaKind = QuickMediaDraft['kind']
type VideoDraft = Omit<CanvasVideoSettings, 'seed'> & { seed: number | '' }

const props = defineProps<{
  imageModels: StudioModelOption[]
  imageEditModels: StudioModelOption[]
  videoModels: StudioModelOption[]
  audioModels: StudioModelOption[]
  references: QuickMediaReference[]
  previews: QuickMediaPreview[]
  loadImageSources: (id: string) => Promise<QuickMediaReference[]>
  visible?: boolean
  busy?: boolean
  error?: string
  notice?: string
}>()
const emit = defineEmits<{
  (event: 'pick-assets'): void
  (event: 'change-kind'): void
  (event: 'project', preview: QuickMediaPreview): void
  (event: 'attach', image: QuickMediaReference): void
  (event: 'remove-reference', id: string): void
  (event: 'restore-references', references: QuickMediaReference[]): void
  (event: 'submit', draft: QuickMediaDraft): void
}>()

const { locale } = useI18n()
const recovery = inject(recoveryKey, null)
const { ui: { UiButton, UiButtonGroup, UiIcon, UiInput, UiNativeSelect, UiNumberStepper, UiRadio, UiTextarea } } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const titleId = useId()
const kind = ref<MediaKind>('image')
const prompts = reactive<Record<MediaKind, string>>({ image: '', video: '', audio: '' })
const modelValues = reactive({ image: '', edit: '', video: '', audio: '' })
const ratio = ref(RATIO_PRESETS[0].label)
const imageSize = ref(RATIO_PRESETS[0].defaultSize)
const imageQuality = ref<ImageStudioImageQuality | undefined>('high')
const imageOutputFormat = ref<ImageStudioOutputFormat | undefined>('png')
const negativePrompt = ref('')
const count = ref(1)
const audioVoiceValues = reactive<Record<string, StudioSpeechVoice>>({})
const video = reactive<VideoDraft>({ mode: 'text', duration: 5, seed: '' })
const firstFrameId = ref('')
const lastFrameId = ref('')
const savedImageEdit = ref(false)
const referenceOrder = ref<string[]>([])
const activePreviewId = ref<string>()
const pickedPreview = shallowRef<{ formKind: MediaKind; preview: QuickMediaPreview }>()
let imageSourceRequest = 0
const previewStage = ref<HTMLElement | null>(null)
const previewStageSize = ref({ width: 0, height: 0 })
const previewMediaSize = ref({ width: 0, height: 0 })
const previewZoom = ref(1)
const previewPan = reactive({ x: 0, y: 0 })
const panning = ref(false)
let panStart: { pointerX: number; pointerY: number; x: number; y: number; pointerId: number } | undefined
const MAX_SEED = 0xffffffff
const MAX_IMAGE_COUNT = 4
const VIDEO_PROMPT_LIMIT = 2000
const QUICK_VIDEO_INPUT_MODES = ['text', 'frames', 'references'] as const
const PREVIEW_ZOOM_MIN = 1
const PREVIEW_ZOOM_MAX = 4
const PREVIEW_ZOOM_STEP = 0.25

const mediaKinds = computed(() => [
  { value: 'image', label: say('图片', 'Image'), icon: Image },
  { value: 'video', label: say('视频', 'Video'), icon: Video },
  { value: 'audio', label: say('配音', 'Voice'), icon: AudioLines },
] as const)
const examples = computed(() => {
  const narration = [
    say('列车穿过最后一条隧道，海面突然亮了起来。那个夏天，我们第一次见到海。', 'The train cleared the last tunnel and the horizon lit up. That summer we saw the sea for the very first time.'),
    say('让午后的阳光多停留一会儿。木质香气，藏着一缕温暖的琥珀。', 'Let the afternoon sun linger. A hint of warm amber rests beneath the scent of cedar.'),
    say('每天清晨，她都会把第一杯咖啡，留给推门进来的老朋友。', 'Every morning she saves the first cup of coffee for the familiar face at the door.'),
  ]
  return studioStarters(locale.value.startsWith('zh')).slice(1).map((item, index) => {
    const shot = item.shots[0]
    const text = kind.value === 'audio' ? narration[index] : kind.value === 'video'
      ? shot.action + say(' 运镜：', ' Camera movement: ') + shot.motion : shot.action
    return { id: item.id, image: item.image, title: item.title, text }
  })
})
const submitLabel = computed(() => kind.value === 'audio' ? say('生成配音', 'Generate voiceover') :
  kind.value === 'video' ? say('生成视频', 'Generate video') : say('生成图片', 'Generate image'))
const submitKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ ↵' : 'Ctrl ↵'
const videoModes = computed<Record<typeof QUICK_VIDEO_INPUT_MODES[number], string>>(() => ({
  text: say('纯文本', 'Text only'),
  frames: say('首尾帧', 'Start / end frames'),
  references: say('参考图', 'Reference images'),
}))
const currentImageRatio = computed(() => RATIO_PRESETS.find(preset => preset.label === ratio.value) ?? RATIO_PRESETS[0])
const imageRatioValue = computed({
  get: () => ratio.value,
  set: value => {
    ratio.value = value
    imageSize.value = currentImageRatio.value.defaultSize
  },
})

const referencesById = computed(() => new Map(props.references.map(reference => [reference.id, reference])))
const orderedReferences = computed(() => referenceOrder.value.flatMap(id => referencesById.value.get(id) ?? []))
const previewChoices = computed(() => {
  const choices = new Map(props.previews.filter(preview => preview.kind === kind.value).map(preview => [preview.id, preview]))
  if (kind.value !== 'audio') {
    for (const reference of props.references) {
      if (!choices.has(reference.id)) choices.set(reference.id, { ...reference, kind: 'image', status: 'success' })
    }
  }
  const picked = pickedPreview.value
  if (picked?.formKind === kind.value && picked.preview.status !== 'error' && !choices.has(picked.preview.id)) choices.set(picked.preview.id, picked.preview)
  return [...choices.values()]
})
const activePreview = computed(() => previewChoices.value.find(preview => preview.id === activePreviewId.value) ?? previewChoices.value[0])
const canUsePreview = computed(() => {
  const preview = activePreview.value
  return Boolean(preview?.src && (!preview.status || preview.status === 'success') && !preview.src.startsWith('data:'))
})
const canZoomPreview = computed(() => Boolean(activePreview.value?.src && activePreview.value.kind !== 'audio'))
const zoomedPreview = computed(() => {
  const stage = previewStageSize.value
  const media = previewMediaSize.value
  if (!stage.width || !stage.height || !media.width || !media.height) return
  const scale = Math.min(stage.width / media.width, stage.height / media.height) * previewZoom.value
  const width = media.width * scale
  const height = media.height * scale
  return { width, height, maxX: Math.max(0, (width - stage.width) / 2), maxY: Math.max(0, (height - stage.height) / 2) }
})
const videoViewBox = computed(() => {
  const bounds = zoomedPreview.value
  if (!bounds || previewZoom.value === PREVIEW_ZOOM_MIN) return
  const { width, height, maxX, maxY } = bounds
  const top = (maxY - previewPan.y) / height * 100
  const right = (maxX + previewPan.x) / width * 100
  const bottom = (maxY + previewPan.y) / height * 100
  const left = (maxX - previewPan.x) / width * 100
  return `inset(${top}% ${right}% ${bottom}% ${left}%)`
})
const previewStatus = computed(() => {
  if (!activePreview.value?.status || activePreview.value.status === 'success') return ''
  return ({
    queued: say('排队中', 'Queued'), running: say('生成中', 'Generating'),
    error: say('生成失败', 'Generation failed'),
  } as const)[activePreview.value.status]
})
const usesFrames = computed(() => kind.value === 'video' && video.mode === 'frames')
const canUseLastFrame = computed(() => videoModelsForInput(props.videoModels, 'frames', true).length > 0)
const showsReferences = computed(() => kind.value === 'image' || usesFrames.value || (kind.value === 'video' && video.mode === 'references'))
const imageEditing = computed(() => kind.value === 'image' && (savedImageEdit.value || orderedReferences.value.length > 0))
const frameFields = computed(() => [
  { key: 'first', selected: firstFrameId.value, label: say('首帧', 'First frame'), placeholder: say('请选择图片', 'Choose an image') },
  { key: 'last', selected: lastFrameId.value, label: say('尾帧（可选）', 'Last frame (optional)'), placeholder: say('无尾帧', 'No last frame') },
] as const)

watch(() => [...referencesById.value.keys()], (ids, previous = []) => {
  const available = new Set(ids)
  const added = ids.filter(id => !previous.includes(id))
  if (added.length) imageSourceRequest += 1
  referenceOrder.value = [...referenceOrder.value.filter(id => available.has(id)), ...added]
  if (!available.has(firstFrameId.value)) firstFrameId.value = ''
  if (!available.has(lastFrameId.value)) lastFrameId.value = ''
  if (added.length && showsReferences.value && !added[0].startsWith('original:')) activePreviewId.value = added[0]
  if (!usesFrames.value || !added.length) return
  for (const id of added) {
    if (!firstFrameId.value) firstFrameId.value = id
    else if (canUseLastFrame.value && !lastFrameId.value && id !== firstFrameId.value) lastFrameId.value = id
  }
}, { immediate: true })

watch(kind, () => {
  emit('change-kind')
  activePreviewId.value = undefined
  imageSourceRequest += 1
}, { flush: 'sync' })
watch(previewChoices, choices => {
  if (!choices.some(preview => preview.id === activePreviewId.value)) activePreviewId.value = choices[0]?.id
})
watch([() => activePreview.value?.id, () => activePreview.value?.src], () => {
  previewMediaSize.value = { width: 0, height: 0 }
  resetPreviewTransform()
})
watch(previewStage, (stage, _previous, onCleanup) => {
  if (!stage) return
  const measure = () => {
    const { width, height } = stage.getBoundingClientRect()
    previewStageSize.value = { width, height }
    clampPreviewPan()
  }
  measure()
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(measure)
  observer.observe(stage)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })

function onPreviewMediaLoad (event: Event) {
  const media = event.currentTarget as HTMLImageElement | HTMLVideoElement
  previewMediaSize.value = 'videoWidth' in media
    ? { width: media.videoWidth, height: media.videoHeight }
    : { width: media.naturalWidth, height: media.naturalHeight }
  clampPreviewPan()
}

function resetPreviewTransform () {
  previewZoom.value = PREVIEW_ZOOM_MIN
  previewPan.x = 0
  previewPan.y = 0
  if (panStart) stopPreviewPan(panStart.pointerId)
}

function clampPreviewPan () {
  const { maxX = 0, maxY = 0 } = zoomedPreview.value ?? {}
  previewPan.x = Math.max(-maxX, Math.min(maxX, previewPan.x))
  previewPan.y = Math.max(-maxY, Math.min(maxY, previewPan.y))
}

function setPreviewZoom (value: number, event?: WheelEvent) {
  const previous = previewZoom.value
  const next = Math.max(PREVIEW_ZOOM_MIN, Math.min(PREVIEW_ZOOM_MAX, Math.round(value * 100) / 100))
  if (next === previous) return
  if (event && previewStage.value) {
    const bounds = previewStage.value.getBoundingClientRect()
    const localX = (event.clientX - bounds.left - bounds.width / 2 - previewPan.x) / previous
    const localY = (event.clientY - bounds.top - bounds.height / 2 - previewPan.y) / previous
    previewPan.x += localX * (previous - next)
    previewPan.y += localY * (previous - next)
  }
  previewZoom.value = next
  if (next === PREVIEW_ZOOM_MIN) resetPreviewTransform()
  else clampPreviewPan()
}

function zoomPreview (direction: -1 | 1) {
  setPreviewZoom(previewZoom.value + direction * PREVIEW_ZOOM_STEP)
}

function handlePreviewWheel (event: WheelEvent) {
  if (!canZoomPreview.value || !event.deltaY) return
  event.preventDefault()
  setPreviewZoom(previewZoom.value + (event.deltaY < 0 ? PREVIEW_ZOOM_STEP : -PREVIEW_ZOOM_STEP), event)
}

function startPreviewPan (event: PointerEvent) {
  if (activePreview.value?.kind !== 'image' || previewZoom.value <= PREVIEW_ZOOM_MIN || event.button !== 0 || panStart) return
  event.preventDefault()
  panStart = { pointerX: event.clientX, pointerY: event.clientY, x: previewPan.x, y: previewPan.y, pointerId: event.pointerId }
  panning.value = true
  previewStage.value?.setPointerCapture(event.pointerId)
}

function movePreviewPan (event: PointerEvent) {
  if (!panStart || panStart.pointerId !== event.pointerId) return
  previewPan.x = panStart.x + event.clientX - panStart.pointerX
  previewPan.y = panStart.y + event.clientY - panStart.pointerY
  clampPreviewPan()
}

function stopPreviewPan (pointerId: number) {
  if (panStart?.pointerId !== pointerId) return
  panStart = undefined
  panning.value = false
  if (previewStage.value?.hasPointerCapture(pointerId)) previewStage.value.releasePointerCapture(pointerId)
}

async function selectPreview (preview: QuickMediaPreview) {
  const saved = preview.generation
  if (saved) kind.value = saved.kind
  activePreviewId.value = preview.id
  if (!saved) return
  prompts[saved.kind] = saved.prompt
  const model = `${saved.providerId}::${saved.model}`
  if (saved.kind === 'audio') {
    const option = props.audioModels.find(item => item.value === model)
    audioVoiceValues[model] = normalizeStudioSpeechVoice(saved.voice, option?.model, option?.audioAdapter)
    modelValues.audio = model
    return
  }
  const request = ++imageSourceRequest
  emit('restore-references', [])
  if (saved.kind === 'video') {
    modelValues.video = model
    firstFrameId.value = ''
    lastFrameId.value = ''
    const { mode, duration, ratio, resolution, seed, motion, generateAudio } = saved.settings
    Object.assign(video, { mode, duration, ratio, resolution, seed: seed ?? '', motion, generateAudio })
    return
  }
  savedImageEdit.value = saved.mode === 'edit'
  modelValues[savedImageEdit.value ? 'edit' : 'image'] = model
  ratio.value = saved.aspectRatio ?? RATIO_PRESETS.find(preset => preset.sizes.includes(saved.size))?.label ?? ''
  imageSize.value = saved.size || currentImageRatio.value.defaultSize
  const options = imageFormOptions(saved)
  imageQuality.value = options.quality
  imageOutputFormat.value = options.outputFormat
  negativePrompt.value = saved.negativePrompt ?? ''
  count.value = Math.max(1, Math.min(MAX_IMAGE_COUNT, saved.n ?? 1))
  if (saved.mode === 'edit') {
    const sources = await props.loadImageSources(preview.id).catch(() => [])
    if (request === imageSourceRequest && sources.length) emit('restore-references', sources)
  }
}

function selectLibraryPreview (preview: QuickMediaPreview) {
  const choice = props.previews.find(item => item.id === preview.id) ?? preview
  pickedPreview.value = { formKind: choice.generation?.kind ?? kind.value, preview: choice }
  void selectPreview(choice)
}

function removeReference (id: string) {
  if (kind.value === 'image' && orderedReferences.value.length === 1) savedImageEdit.value = false
  emit('remove-reference', id)
}

const promptField = ref<HTMLTextAreaElement>()
function start (media?: MediaKind) {
  if (media) kind.value = media
  void nextTick(() => {
    promptField.value?.focus({ preventScroll: true })
    if (promptField.value) promptField.value.closest('.quick-fields')?.scrollTo({ top: 0 })
  })
}
function useExample (text: string) {
  prompt.value = text
  start()
}

function attachPreview (asVideo: boolean) {
  const preview = activePreview.value
  if (!canUsePreview.value || preview?.kind !== 'image') return
  if (!referencesById.value.has(preview.id)) emit('attach', preview)
  if (asVideo) {
    kind.value = 'video'
    video.mode = 'frames'
    firstFrameId.value = preview.id
    lastFrameId.value = ''
  }
  activePreviewId.value = preview.id
  start()
}

function onPromptKey (event: KeyboardEvent) {
  if (event.isComposing || event.repeat || !(event.metaKey || event.ctrlKey)) return
  event.preventDefault()
  submit()
}

function pausePreview () {
  previewStage.value?.querySelectorAll('video, audio').forEach(player => (player as HTMLMediaElement).pause())
}
watch(() => props.visible, value => { if (!value) pausePreview() })
onDeactivated(pausePreview)
defineExpose({ selectLibraryPreview, start })

watch(usesFrames, frames => {
  if (frames && !firstFrameId.value) firstFrameId.value = orderedReferences.value[0]?.id ?? ''
})
watch([kind, () => props.videoModels], ([media, models]) => {
  if (media === 'video' && video.mode === 'text' && !videoModelsForInput(models, 'text').length &&
      videoModelsForInput(models, 'frames').length) video.mode = 'frames'
})
watch(() => video.mode, mode => {
  if (mode !== 'video-references' && video.duration === -1) video.duration = 5
})

function setFrame (frame: 'first' | 'last', event: Event) {
  const id = (event.target as HTMLSelectElement).value
  if (frame === 'first') firstFrameId.value = id
  else lastFrameId.value = id
}

function moveReference (index: number, delta: number) {
  const order = referenceOrder.value
  const next = index + delta
  if (next < 0 || next >= order.length) return
  const [id] = order.splice(index, 1)
  order.splice(next, 0, id)
}

const modelKey = computed(() => imageEditing.value ? 'edit' : kind.value)
const modelOptions = computed(() => modelKey.value === 'video'
  ? videoModelsForInput(props.videoModels, video.mode, Boolean(lastFrameId.value))
  : { image: props.imageModels, edit: props.imageEditModels, audio: props.audioModels }[modelKey.value])
const selectedModel = computed(() => modelOptions.value.find(option => option.value === modelValues[modelKey.value])
  ?? modelOptions.value[0])
const selectedAudioModel = computed(() => props.audioModels.find(option => option.value === modelValues.audio) ?? props.audioModels[0])
const voice = computed<StudioSpeechVoice>({
  get () {
    const option = selectedAudioModel.value
    return option ? audioVoiceValues[option.value] ?? defaultStudioSpeechVoice(option.model, option.audioAdapter) : ''
  },
  set (value) {
    const option = selectedAudioModel.value
    if (option) audioVoiceValues[option.value] = value
  }
})
const modelValue = computed({ get: () => selectedModel.value?.value ?? '', set: value => { modelValues[modelKey.value] = value } })
const videoModel = computed(() => kind.value === 'video' ? selectedModel.value?.model ?? '' : '')
const videoAdapter = computed(() => kind.value === 'video' ? selectedModel.value?.videoAdapter : undefined)
const audioAdapter = computed(() => kind.value === 'audio' ? selectedModel.value?.audioAdapter : undefined)
const voicePresets = computed(() => {
  const model = selectedAudioModel.value
  return model && model.audioAdapter !== 'ark-agent-plan' && defaultStudioSpeechVoice(model.model, model.audioAdapter) ? STUDIO_SPEECH_VOICES : []
})
const audioVoicePlaceholder = computed(() => audioAdapter.value === 'ark-agent-plan'
  ? say('输入当前模型已开通的 speaker ID', 'Enter a speaker ID enabled for this model')
  : say('输入当前模型支持的音色名称或 ID', 'Enter a voice name or ID supported by this model'))
const usesOpenAiVideo = computed(() => videoAdapter.value === 'openai-compatible')
const usesHappyWanVideo = computed(() => videoAdapter.value === 'maaswan-happywan')
const supportsMultipleVideoInputs = computed(() => !videoAdapter.value || videoAdapter.value === 'ark' || usesHappyWanVideo.value)
const referenceLimit = computed(() => kind.value === 'image' ? MAX_STUDIO_INPUT_IMAGES : maxVideoReferenceImages(videoModel.value))
const durationLimit = computed(() => maxVideoDuration(videoModel.value, videoAdapter.value))
const supportsSeed = computed(() => !videoModelIssue(videoModel.value, { seed: 0, videoAdapter: videoAdapter.value }))
const showNativeAudio = computed(() => usesHappyWanVideo.value ||
  (supportsMultipleVideoInputs.value && /^(?:ep-)|seedance[-_. ](?:1[-_.]5|2)(?:[-_. ]|$)/i.test(videoModel.value)))
const videoSettings = computed(() => normalizeVideoSettings({
  ...video,
  seed: supportsSeed.value && video.seed !== '' ? video.seed : undefined,
  generateAudio: showNativeAudio.value ? video.generateAudio : undefined,
}))
const videoContract = computed(() => videoSettings.value && ({
  ...videoSettings.value, hasLastFrame: usesFrames.value && Boolean(lastFrameId.value), videoAdapter: videoAdapter.value,
  referenceImageCount: video.mode === 'references' ? orderedReferences.value.length : 0,
}))
const videoCompatibility = computed(() => videoContract.value && videoModelIssue(videoModel.value, videoContract.value))
const videoRepair = computed(() => videoContract.value && videoDraftRepair(videoModel.value, videoContract.value))

watch(usesOpenAiVideo, (enabled) => {
  if (!enabled) return
  if (!OPENAI_VIDEO_DURATIONS.some(duration => duration === video.duration)) video.duration = OPENAI_VIDEO_DURATIONS[0]
  if (video.ratio !== '16:9' && video.ratio !== '9:16') video.ratio = undefined
  if (video.resolution !== '720p') video.resolution = undefined
})
const promptLimit = computed(() => kind.value === 'audio' ? STUDIO_SPEECH_TEXT_LIMIT : kind.value === 'video' ? VIDEO_PROMPT_LIMIT : 4000)
const prompt = computed({ get: () => prompts[kind.value], set: value => { prompts[kind.value] = value } })
const promptLabel = computed(() => kind.value === 'audio' ? say('朗读文本', 'Narration text') : say('提示词', 'Prompt'))
const placeholder = computed(() => ({
  image: say('例如：晨雾中的玻璃温室，柔和逆光，胶片质感', 'Example: a glass greenhouse in morning fog, with soft backlight and film grain'),
  video: say('例如：一辆旧车驶过雨夜街道，窗面反射暖色霓虹', 'Example: an old car crosses a rainy street as warm neon reflects in its windows'),
  audio: say('输入要朗读的台词或旁白。', 'Enter the dialogue or narration to read aloud.'),
})[kind.value])
const disabledReason = computed(() => {
  if (kind.value === 'video' && video.mode === 'video-references') return say('快速生成暂不支持视频参考，请改选输入方式。', 'Quick Generate does not support video references. Choose another input mode.')
  if (kind.value === 'video' && !modelValue.value && props.videoModels.length) return say('没有模型支持当前视频输入，请切换输入方式或调整素材。', 'No model supports these video inputs. Change the input mode or assets.')
  if (!modelValue.value) return imageEditing.value
    ? say('没有可用的修图模型。请配置修图模型，或移除参考图后文生图。', 'No image editing model is available. Configure one or remove the reference images to generate from text.')
    : say('请在「设置 → 模型服务」中启用对应的生成模型。', 'Enable a compatible model in Settings → Model Providers.')
  if (showsReferences.value && !usesFrames.value && orderedReferences.value.length > referenceLimit.value) {
    return say(`请保留最多 ${referenceLimit.value} 张参考图。`, `Keep at most ${referenceLimit.value} reference images.`)
  }
  if (imageEditing.value && !orderedReferences.value.length) return say('请添加至少一张参考图。', 'Add at least one reference image.')
  if (kind.value !== 'video') return ''
  if (!videoSettings.value) return say('请检查视频设置，随机种子须为有效整数或留空。', 'Check the video settings. Leave seed blank or enter a valid whole number.')
  if (videoCompatibility.value) return say(`所选模型不支持当前参数。${videoCompatibility.value}`, videoCompatibility.value)
  if (usesFrames.value && !firstFrameId.value) return say('请从素材库选择首帧图。', 'Choose a first frame from the asset library.')
  if (video.mode === 'references' && !orderedReferences.value.length) return say('请添加至少一张参考图。', 'Add at least one reference image.')
  const motion = videoSettings.value.motion
  const referenceTask = videoSettings.value.referenceTaskType
  if (referenceTask === 'edit' && videoSettings.value.duration !== -1) return say('编辑视频模式必须使用自动时长。', 'Video edit mode requires automatic duration.')
  if ((referenceTask === 'edit' || referenceTask === 'extend') && videoSettings.value.ratio !== 'adaptive') return say('编辑或续写视频需要自适应画幅。', 'Video edit and extend require adaptive ratio.')
  if (Array.from(motion ? `${prompt.value.trim()}\nCamera: ${motion}` : prompt.value.trim()).length > VIDEO_PROMPT_LIMIT) {
    return say('请缩短提示词或运镜描述。', 'Shorten the prompt or camera movement description.')
  }
  return ''
})

const submittedProviderId = ref<string>()
function submit () {
  if (props.busy || disabledReason.value || !prompt.value.trim() || !modelValue.value) return
  submittedProviderId.value = selectedModel.value?.providerId
  const request = { model: modelValue.value, prompt: prompt.value.trim() }
  if (kind.value === 'image') {
    emit('submit', {
      ...request, kind: 'image', size: imageSize.value, aspectRatio: ratio.value || undefined, quality: imageQuality.value,
      outputFormat: imageOutputFormat.value, negativePrompt: negativePrompt.value.trim() || undefined,
      count: count.value, references: [...referenceOrder.value],
    })
  } else if (kind.value === 'video' && videoSettings.value) {
    emit('submit', {
      ...request, kind: 'video', settings: videoSettings.value,
      ...(usesFrames.value ? { firstFrameId: firstFrameId.value, lastFrameId: lastFrameId.value || undefined } : {}),
      references: video.mode === 'references' ? [...referenceOrder.value] : [],
    })
  } else if (kind.value === 'audio') {
    emit('submit', { ...request, kind: 'audio', voice: voice.value })
  }
}
</script>

<template>
  <section class="quick-generate" :aria-labelledby="titleId">
    <form class="quick-form" :aria-busy="busy" @submit.prevent="submit">
      <div class="quick-settings">
      <header class="quick-header">
        <div class="header-copy">
          <h2 :id="titleId">{{ say('快速生成', 'Quick Generate') }}</h2>
          <p>{{ say('结果自动保存到素材库', 'Results saved to Assets') }}</p>
        </div>
        <UiButtonGroup class="quick-switch" variant="segmented" :aria-label="say('生成类型', 'Media type')">
          <UiButton v-for="item in mediaKinds" :key="item.value" type="button" variant="ghost" size="sm"
            class="quick-kind" :data-kind="item.value" :aria-pressed="kind === item.value" :disabled="busy" @click="start(item.value)">
            <component :is="item.icon" /> {{ item.label }}
          </UiButton>
        </UiButtonGroup>
      </header>

      <fieldset class="quick-fields" :disabled="busy">
        <div class="quick-main">
          <label class="quick-field">
            <span class="quick-prompt-label">{{ promptLabel }}<small>{{ prompt.length }} / {{ promptLimit }}</small></span>
            <UiTextarea as-child><textarea ref="promptField" v-model="prompt" class="quick-prompt" rows="4" :aria-label="promptLabel"
              :maxlength="promptLimit" :placeholder="placeholder" @keydown.enter="onPromptKey" /></UiTextarea>
          </label>

          <fieldset v-if="kind === 'video'" class="quick-video-mode">
            <legend>{{ say('视频输入', 'Video input') }}</legend>
            <div class="quick-mode-options">
              <label v-if="video.mode === 'video-references'">
                <UiRadio as-child><input type="radio" checked disabled></UiRadio> {{ say('视频参考', 'Video reference') }}
              </label>
              <label v-for="mode in QUICK_VIDEO_INPUT_MODES" :key="mode">
                <UiRadio as-child><input v-model="video.mode" type="radio" :name="`${titleId}-video-mode`" :value="mode"
                  :disabled="!!videoModels.length && !videoModelsForInput(videoModels, mode).length"></UiRadio> {{ videoModes[mode] }}
              </label>
            </div>
          </fieldset>

          <section v-if="showsReferences" class="quick-references" :aria-label="say('图片素材', 'Image assets')">
            <div class="quick-asset-header">
              <div>
                <strong>{{ usesFrames ? say('关键帧素材', 'Keyframe assets') : say('参考图', 'Reference images') }}</strong>
                <p class="quick-hint">{{ usesFrames ? (canUseLastFrame ? say('选择首帧，也可选用尾帧。', 'Choose the first frame and optionally add a last frame.') : say('选择首帧图。', 'Choose a first frame.'))
                  : kind === 'image' ? say('添加图片会切换到参考图编辑。', 'Adding images switches to image editing.')
                  : say('列表顺序即视频的参考图顺序。', 'The list determines the video reference order.') }}</p>
              </div>
              <UiButton type="button" variant="secondary" size="sm" class="quick-pick-assets" :disabled="orderedReferences.length >= referenceLimit" @click="emit('pick-assets')">
                <UiIcon name="folder-open" /> {{ say('选择素材', 'Choose assets') }}
              </UiButton>
            </div>

            <div v-if="usesFrames" class="quick-field-pair">
              <label v-for="frame in frameFields" :key="frame.key" class="quick-field">
                <span>{{ frame.label }}</span>
                <UiNativeSelect as-child><select :value="frame.selected" :disabled="frame.key === 'last' && !canUseLastFrame && !frame.selected" @change="setFrame(frame.key, $event)">
                  <option value="">{{ frame.placeholder }}</option>
                  <option v-for="reference in orderedReferences" :key="reference.id" :value="reference.id" :disabled="frame.key === 'last' && !canUseLastFrame">{{ reference.title }}</option>
                </select></UiNativeSelect>
              </label>
            </div>

            <ol v-if="orderedReferences.length" class="quick-reference-list" :aria-label="say('选中的图片素材', 'Selected image assets')">
              <li v-for="(reference, index) in orderedReferences" :key="reference.id" class="quick-reference">
                <span v-if="!usesFrames" class="quick-reference-index">{{ index + 1 }}</span>
                <img v-if="reference.src" :src="reference.src" alt="" loading="lazy" decoding="async">
                <div class="quick-reference-label">
                  <span :title="reference.title">{{ reference.title }}</span>
                  <small v-if="usesFrames && (reference.id === firstFrameId || reference.id === lastFrameId)">
                    {{ [reference.id === firstFrameId ? say('首帧', 'First frame') : '', reference.id === lastFrameId ? say('尾帧', 'Last frame') : ''].filter(Boolean).join(' / ') }}
                  </small>
                </div>
                <div class="quick-reference-actions">
                  <template v-if="!usesFrames && orderedReferences.length > 1">
                    <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === 0" :aria-label="say(`上移参考图 ${index + 1}`, `Move reference ${index + 1} up`)" @click="moveReference(index, -1)">↑</UiButton>
                    <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === orderedReferences.length - 1" :aria-label="say(`下移参考图 ${index + 1}`, `Move reference ${index + 1} down`)" @click="moveReference(index, 1)">↓</UiButton>
                  </template>
                  <UiButton type="button" variant="ghost" size="icon-xs" :aria-label="say(`移除 ${reference.title}`, `Remove ${reference.title}`)" @click="removeReference(reference.id)"><UiIcon name="x" /></UiButton>
                </div>
              </li>
            </ol>
          </section>
        </div>

        <aside class="quick-parameters" :aria-label="say('生成参数', 'Generation settings')">
          <label class="quick-field">
            <span>{{ imageEditing ? say('修图模型', 'Image editing model') : kind === 'video' ? say('视频模型', 'Video model') : kind === 'audio' ? say('语音模型', 'Speech model') : say('生图模型', 'Image model') }}</span>
            <UiNativeSelect as-child><select v-model="modelValue" :disabled="busy || !modelOptions.length">
              <option v-if="!modelOptions.length" value="">{{ say('无可用模型', 'No available models') }}</option>
              <option v-for="option in modelOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select></UiNativeSelect>
          </label>

          <template v-if="kind === 'image'">
            <div class="quick-field-pair">
              <label class="quick-field">
                <span>{{ say('宽高比', 'Aspect ratio') }}</span>
                <UiNativeSelect as-child><select v-model="imageRatioValue">
                  <option v-if="!ratio" value="">{{ say('未指定', 'Unspecified') }}</option>
                  <option v-else-if="currentImageRatio.label !== ratio" :value="ratio">{{ ratio }}</option>
                  <option v-for="preset in RATIO_PRESETS" :key="preset.label" :value="preset.label">{{ preset.label }}</option>
                </select></UiNativeSelect>
              </label>
              <label class="quick-field">
                <span>{{ say('尺寸', 'Size') }}</span>
                <UiNativeSelect as-child><select v-model="imageSize">
                  <option v-if="!currentImageRatio.sizes.includes(imageSize)" :value="imageSize">{{ imageSize }}</option>
                  <option v-for="preset in currentImageRatio.sizePresets" :key="preset.value" :value="preset.value">{{ preset.label }} · {{ preset.value }}</option>
                </select></UiNativeSelect>
              </label>
            </div>
            <div class="quick-field-pair">
              <label class="quick-field">
                <span>{{ say('质量', 'Quality') }}</span>
                <UiNativeSelect as-child><select v-model="imageQuality">
                  <option :value="undefined">{{ say('服务商默认', 'Provider default') }}</option>
                  <option v-for="quality in (['high', 'auto', 'medium', 'low'] as const)" :key="quality" :value="quality">{{ say({ high: '高', auto: '自动', medium: '中', low: '低' }[quality], { high: 'High', auto: 'Auto', medium: 'Medium', low: 'Low' }[quality]) }}</option>
                </select></UiNativeSelect>
              </label>
              <label class="quick-field">
                <span>{{ say('输出格式', 'Output format') }}</span>
                <UiNativeSelect as-child><select v-model="imageOutputFormat">
                  <option :value="undefined">{{ say('服务商默认', 'Provider default') }}</option>
                  <option v-for="format in (['png', 'webp', 'jpeg'] as const)" :key="format" :value="format">{{ format.toUpperCase() }}</option>
                </select></UiNativeSelect>
              </label>
            </div>
            <label v-if="!imageEditing" class="quick-field">
              <span>{{ say('负向提示词（可选）', 'Negative prompt (optional)') }}</span>
              <UiTextarea as-child><textarea v-model="negativePrompt" rows="2" maxlength="4000" :placeholder="say('描述需要避免的元素或效果', 'Describe elements or effects to avoid')" /></UiTextarea>
            </label>
            <div class="quick-field">
              <span>{{ say('数量', 'Count') }}</span>
              <UiNumberStepper v-model="count" :min="1" :max="MAX_IMAGE_COUNT" :disabled="busy" :label="say('生成数量', 'Image count')"
                :decrease-label="say('减少数量', 'Fewer images')" :increase-label="say('增加数量', 'More images')" />
            </div>
          </template>

          <template v-else-if="kind === 'video'">
            <div class="quick-field-pair">
              <label class="quick-field">
                <span>{{ say('宽高比', 'Aspect ratio') }}</span>
                <UiNativeSelect as-child><select v-model="video.ratio">
                  <option :value="undefined">{{ say('模型默认', 'Model default') }}</option>
                  <option v-for="item in VIDEO_RATIOS" :key="item" :value="item" :disabled="!!videoModelIssue(videoModel, { mode: video.mode, ratio: item, videoAdapter })">{{ item === 'adaptive' ? say('自适应', 'Adaptive') : item }}</option>
                </select></UiNativeSelect>
              </label>
              <label class="quick-field">
                <span>{{ say('分辨率', 'Resolution') }}</span>
                <UiNativeSelect as-child><select v-model="video.resolution">
                  <option :value="undefined">{{ say('模型默认', 'Model default') }}</option>
                  <option v-for="item in VIDEO_RESOLUTIONS" :key="item" :value="item" :disabled="!!videoModelIssue(videoModel, { resolution: item, videoAdapter })">{{ item }}</option>
                </select></UiNativeSelect>
              </label>
            </div>
            <div class="quick-field-pair">
              <div class="quick-field">
                <span>{{ say('时长（秒）', 'Duration (seconds)') }}</span>
                <UiNativeSelect v-if="usesOpenAiVideo" as-child><select v-model="video.duration" :aria-label="say('视频时长', 'Video duration')">
                  <option v-for="duration in OPENAI_VIDEO_DURATIONS" :key="duration" :value="duration">{{ duration }}s</option>
                </select></UiNativeSelect>
                <UiNumberStepper v-else v-model="video.duration" :min="VIDEO_MIN_DURATION" :max="durationLimit" :disabled="busy"
                  :label="say('视频时长', 'Video duration')" :decrease-label="say('缩短时长', 'Shorten duration')" :increase-label="say('增加时长', 'Extend duration')" />
              </div>
              <label v-if="supportsSeed" class="quick-field">
                <span>{{ say('随机种子', 'Random seed') }}</span>
                <UiInput as-child><input v-model.number="video.seed" type="number" step="1" min="-1" :max="MAX_SEED" :placeholder="say('模型默认', 'Model default')"></UiInput>
              </label>
            </div>
            <label class="quick-field">
              <span>{{ say('运镜（可选）', 'Camera motion (optional)') }}</span>
              <UiInput as-child><input v-model="video.motion" maxlength="300" :placeholder="say('例如：缓慢推近', 'Example: slow dolly in')"></UiInput>
            </label>
            <label v-if="showNativeAudio" class="quick-field">
              <span>{{ say('原生音频', 'Native audio') }}</span>
              <UiNativeSelect as-child><select v-model="video.generateAudio">
                <option :value="undefined">{{ say('模型默认', 'Model default') }}</option>
                <option :value="true">{{ say('生成音频', 'Generate audio') }}</option>
                <option :value="false">{{ say('静音视频', 'Silent video') }}</option>
              </select></UiNativeSelect>
            </label>
          </template>

          <label v-else class="quick-field">
            <span>{{ say('音色名称 / ID', 'Voice name / ID') }}</span>
            <UiInput as-child class="quick-voice"><input v-model="voice" maxlength="128" :placeholder="audioVoicePlaceholder"></UiInput>
          </label>
          <div v-if="kind === 'audio' && voicePresets.length" class="voice-presets" role="group" :aria-label="say('常用音色', 'Voice presets')">
            <UiButton v-for="preset in voicePresets" :key="preset" type="button" size="sm" variant="secondary" :aria-pressed="voice === preset" @click="voice = preset">{{ preset }}</UiButton>
          </div>
          <p v-if="kind === 'audio'" class="quick-hint">{{ say('各模型分别记忆音色。也可以输入供应商支持的音色名称或 ID。', 'Each model remembers your choice. You can also type a voice name or ID supported by the provider.') }}</p>
        </aside>
      </fieldset>

      <footer class="quick-footer">
        <div v-if="error || disabledReason || notice">
          <StudioTaskRecovery v-if="error && ['credentials', 'permission', 'model'].includes(failureCause(error))"
            :kind="kind" :provider-id="submittedProviderId" :error="error" />
          <p v-else-if="error" class="quick-error" role="alert">{{ error }}</p>
          <p v-else-if="disabledReason" class="quick-hint" role="status">{{ disabledReason }}
            <UiButton v-if="videoRepair" type="button" variant="secondary" size="xs" class="fix-video-draft" :disabled="busy"
              @click="Object.assign(video, videoRepair)">{{ say('修正草稿参数', 'Fix draft settings') }}</UiButton>
            <UiButton v-else-if="!modelValue && recovery" variant="ghost" size="xs" type="button" @click="recovery.openSettings()">{{ say('检查模型服务', 'Model providers') }}</UiButton>
          </p>
          <p v-else-if="notice" class="quick-hint" role="status">{{ notice }}</p>
        </div>
        <UiButton type="submit" variant="default" size="sm" class="quick-submit" :disabled="busy || !prompt.trim() || !!disabledReason">
          <Sparkles /> {{ busy ? say('正在提交…', 'Submitting…') : submitLabel }}<kbd>{{ submitKey }}</kbd>
        </UiButton>
      </footer>
      </div>

      <aside class="quick-preview" :aria-label="say('生成预览', 'Generation preview')">
        <div ref="previewStage" class="quick-preview-stage" :class="[`preview-${activePreview?.kind || kind}`, { 'is-zoomed': previewZoom > PREVIEW_ZOOM_MIN, 'is-panning': panning }]"
          @wheel="handlePreviewWheel" @pointerdown="startPreviewPan" @pointermove="movePreviewPan" @pointerup="stopPreviewPan($event.pointerId)"
          @pointercancel="stopPreviewPan($event.pointerId)" @lostpointercapture="stopPreviewPan($event.pointerId)">
          <div v-if="activePreview?.status === 'error'" class="quick-failure">
            <strong>{{ previewStatus }}</strong>
            <StudioTaskRecovery :job-id="activePreview.id" :kind="activePreview.kind" :error="activePreview.error" />
          </div>
          <video v-else-if="activePreview?.kind === 'video' && activePreview.src" :key="`video:${activePreview.id}`" :src="activePreview.src" controls playsinline preload="metadata"
            :aria-label="activePreview.title" :style="{ objectViewBox: videoViewBox }" @loadedmetadata="onPreviewMediaLoad" @resize="onPreviewMediaLoad" />
          <audio v-else-if="activePreview?.kind === 'audio' && activePreview.src" :src="activePreview.src" controls preload="metadata" :aria-label="activePreview.title" />
          <img v-else-if="activePreview?.kind === 'image' && activePreview.src" :key="`image:${activePreview.id}`" class="quick-preview-image" :src="activePreview.src"
            :alt="activePreview.title" decoding="async" :style="{ transform: `translate(${previewPan.x}px, ${previewPan.y}px) scale(${previewZoom})` }"
            @load="onPreviewMediaLoad" @dragstart.prevent />
          <div v-else-if="activePreview" class="quick-preview-empty" role="status">
            <UiIcon :name="kind === 'audio' ? 'headphones' : kind === 'video' ? 'play' : 'image'" />
            <strong>{{ previewStatus || say('暂无可播放预览', 'Preview is not available yet') }}</strong>
            <p v-if="!activePreview.error">{{ say('任务完成后可在这里预览。', 'Your work will appear here when ready.') }}</p>
          </div>
          <section v-else class="quick-examples">
            <h3>{{ kind === 'audio' ? say('试读一段旁白', 'Try a voiceover') : say('从一段灵感开始', 'Start with an idea') }}</h3>
            <p>{{ kind === 'audio' ? say('选择一段文案，修改后生成配音。', 'Choose a script and make it your own.')
              : say('选择示例填入提示词，编辑后再生成。', 'Choose an example to fill in your prompt, then edit before generating.') }}</p>
            <div class="quick-example-list">
              <UiButton v-for="item in examples" :key="item.id" variant="custom" type="button" class="quick-example" :disabled="busy"
                :aria-label="say('填入示例 · ', 'Use example · ') + item.title" :title="item.text" @click="useExample(item.text)">
                <img :src="item.image" alt="" loading="lazy" />
                <strong>{{ item.title }} <ArrowUpRight /></strong>
                <span>{{ item.text }}</span>
              </UiButton>
            </div>
          </section>
          <div v-if="canZoomPreview" class="quick-zoom-controls" role="group" :aria-label="say('预览缩放', 'Preview zoom')" @pointerdown.stop>
            <UiButton as-child variant="custom"><button type="button" :disabled="previewZoom <= PREVIEW_ZOOM_MIN" :aria-label="say('缩小预览', 'Zoom out preview')" @click="zoomPreview(-1)">−</button></UiButton>
            <UiButton as-child variant="custom"><button type="button" class="quick-zoom-reset" :aria-label="say('适配预览框', 'Fit to preview')" @click="resetPreviewTransform">{{ Math.round(previewZoom * 100) }}%</button></UiButton>
            <UiButton as-child variant="custom"><button type="button" :disabled="previewZoom >= PREVIEW_ZOOM_MAX" :aria-label="say('放大预览', 'Zoom in preview')" @click="zoomPreview(1)">＋</button></UiButton>
          </div>
          <span v-if="previewStatus && activePreview?.src && activePreview.status !== 'error'" class="quick-preview-status" :class="`status-${activePreview.status}`" role="status">{{ previewStatus }}</span>
        </div>
        <div v-if="previewChoices.length" class="quick-preview-strip" :aria-label="say('参考与生成结果', 'References and generated results')">
          <div class="quick-history">
          <UiButton v-for="preview in previewChoices" :key="preview.id" as-child variant="custom"><button type="button" class="quick-preview-thumb"
            :class="{ selected: activePreview?.id === preview.id }" :aria-pressed="activePreview?.id === preview.id"
            :title="preview.title" :aria-label="preview.title" @click="selectPreview(preview)">
            <img v-if="preview.kind === 'image' && preview.src" :src="preview.thumbSrc || preview.src" alt="" loading="lazy" decoding="async">
            <video v-else-if="preview.kind === 'video' && preview.src" :src="preview.src" muted playsinline preload="metadata" aria-hidden="true" />
            <span v-else class="quick-preview-thumb-icon"><UiIcon :name="preview.kind === 'audio' ? 'headphones' : preview.kind === 'video' ? 'play' : 'image'" /></span>
            <small v-if="preview.status && preview.status !== 'success'">{{ preview.status === 'error' ? '!' : '…' }}</small>
          </button></UiButton>
          </div>
          <div v-if="activePreview && canUsePreview" class="quick-result-actions">
            <UiButton v-if="activePreview.kind === 'image' && kind === 'image' && !referencesById.has(activePreview.id)" type="button" variant="secondary"
              size="sm" class="quick-result-reference" :title="say('用作参考图', 'Use as reference')" :aria-label="say('用作参考图', 'Use as reference')"
              :disabled="busy || orderedReferences.length >= referenceLimit" @click="attachPreview(false)"><ImagePlus /></UiButton>
            <UiButton v-if="activePreview.kind === 'image' && kind === 'image'" type="button" variant="secondary" size="sm" class="quick-result-video"
              :title="say('用作视频首帧', 'Use as first video frame')" :aria-label="say('用作视频首帧', 'Use as first video frame')" :disabled="busy || (!referencesById.has(activePreview.id) && orderedReferences.length >= referenceLimit)" @click="attachPreview(true)">
              <Film /><span>{{ say('图生视频', 'Animate') }}</span>
            </UiButton>
            <UiButton type="button" variant="default" size="sm" class="quick-to-project" :title="say('加入项目', 'Add to project')"
              :aria-label="say('加入项目', 'Add to project')" @click="emit('project', activePreview)"><Plus /><span>{{ say('加入项目', 'Add to project') }}</span></UiButton>
          </div>
        </div>
      </aside>
    </form>
  </section>
</template>

<style scoped>
.quick-generate { container: quick / inline-size; --pad: clamp(14px, 1.85cqw, 26px); display: flex; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.quick-form { display: grid; flex: 1; min-width: 0; min-height: 0; grid-template-columns: clamp(340px, 34%, 460px) minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
.quick-settings { display: flex; min-width: 0; min-height: 0; flex-direction: column; overflow: hidden; border-inline-end: 1px solid var(--ui-stroke); background: var(--ui-surface); }
.quick-header, .quick-asset-header, .quick-footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.quick-header { flex: none; padding: var(--pad) var(--pad) 0; gap: 16px; }
.header-copy { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; flex: 1 1 100%; flex-wrap: wrap; }
.header-copy h2 { margin: 0; font-size: 19px; font-weight: 620; letter-spacing: -.025em; }
.header-copy p, .quick-hint, .quick-error { margin: 0; color: var(--ui-muted); font-size: 12px; overflow-wrap: anywhere; line-height: 1.55; }
.quick-header .quick-switch[data-slot='button-group'] { flex: 1 1 100%; padding: 4px; border-radius: 11px; background: var(--ui-field); gap: 3px; }
.quick-switch .quick-kind[data-slot=button] { flex: 1; gap: 7px; background: transparent; color: var(--ui-muted); height: 33px; }
.quick-switch .quick-kind[data-slot=button]:hover { color: var(--ui-ink); }
.quick-switch .quick-kind[data-slot=button][aria-pressed=true] { background: var(--ui-surface); color: var(--ui-accent-ink); box-shadow: 0 1px 3px #14172812; font-weight: 600; }
.quick-fields { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; min-height: 0; min-width: 0; flex: 1; gap: 17px; padding: 18px var(--pad); margin: 0; overflow: auto; border: 0; }
.quick-prompt-label { display: flex; align-items: center; justify-content: space-between; gap: 5px; }
.quick-prompt-label small { font-size: 11px; color: var(--ui-muted); font-weight: 400; font-variant-numeric: tabular-nums; }
.quick-field .quick-prompt { font-size: 14px; line-height: 1.7; padding: 10px 12px; min-height: 111px; border-radius: 10px; }
.quick-field .quick-prompt::placeholder { color: var(--ui-muted); }
.quick-main, .quick-parameters { display: grid; min-width: 0; align-content: start; gap: 14px; padding: 0; }
.quick-parameters { border: 0; }
.voice-presets { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 7px; }
.voice-presets button[aria-pressed=true] { background: var(--studio-selection); color: var(--ui-accent-ink); box-shadow: inset 0 0 0 1px var(--studio-accent-border); }
.quick-field { display: grid; min-width: 0; align-content: start; gap: 6px; font-size: 13px; }
.quick-field > span { font-weight: 600; }
.quick-field :deep([data-slot='input']), .quick-field :deep([data-slot='select-trigger']), .quick-field textarea { width: 100%; min-width: 0; }
.quick-field textarea { max-height: 200px; resize: vertical; }
.quick-field-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.quick-video-mode { min-width: 0; padding: 0; border: 0; margin: 0; }
.quick-video-mode legend { margin-bottom: 5px; font-size: 13px; font-weight: 600; }
.quick-mode-options { display: flex; flex-wrap: wrap; gap: 6px; }
.quick-mode-options label { display: inline-flex; align-items: center; gap: 5px; padding: 6px 8px; cursor: pointer; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-sm); font-size: 12px; }
.quick-mode-options label:has(:checked) { color: var(--ui-accent-ink); background: var(--studio-selection); border-color: var(--studio-accent-border); }
.quick-mode-options input { margin: 0; accent-color: var(--ui-accent-ink); }
.quick-references { display: grid; gap: 10px; padding: 0 0 14px; border-bottom: 1px solid var(--ui-stroke); }
.quick-asset-header { gap: 7px; }
.quick-asset-header > div { flex: 1 1 135px; }
.quick-asset-header .quick-pick-assets { gap: 6px; }
.quick-asset-header .quick-hint { margin-top: 3px; }
.quick-asset-header strong { font-size: 13px; }
.quick-reference-list { display: grid; gap: 6px; list-style: none; padding: 0; margin: 0; }
.quick-reference { display: flex; min-width: 0; align-items: center; gap: 7px; padding: 5px 2px; border-bottom: 1px solid var(--ui-stroke); }
.quick-reference img { flex: none; width: 44px; height: 36px; border-radius: 4px; object-fit: cover; }
.quick-reference-index, .quick-reference small { color: var(--ui-muted); font-size: 11px; }
.quick-reference-label { display: grid; min-width: 0; flex: 1; font-size: 12px; }
.quick-reference-label > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.quick-reference-actions { display: flex; gap: 2px; }
.quick-footer { flex: none; justify-content: flex-end; border-top: 1px solid var(--ui-stroke); padding: 14px var(--pad); gap: 10px; background: var(--ui-surface); }
.quick-footer > div { flex: 1 1 100%; min-width: 0; max-height: 72px; overflow-y: auto; }
.quick-footer .quick-submit[data-slot=button] { position: relative; width: 100%; height: 42px; border-radius: 10px; font-weight: 600; font-size: 14px; gap: 8px; }
.quick-submit kbd { position: absolute; right: 12px; font: 12px system-ui; opacity: .8; }
.quick-error { color: var(--ui-danger); }
.quick-preview { container: results / inline-size; display: grid; min-width: 0; min-height: 0; grid-template-rows: minmax(0, 1fr) auto; background: var(--ui-canvas); }
.quick-preview-status { position: absolute; z-index: 1; inset: 8px auto auto 8px; max-width: calc(100% - 116px); padding: 4px 8px; border-radius: 999px; color: var(--ui-muted); background: var(--ui-field); font-size: 11px; overflow-wrap: anywhere; pointer-events: none; }
.quick-preview-status.status-error { color: var(--ui-danger); }
.quick-zoom-controls { position: absolute; z-index: 1; inset: 8px 8px auto auto; display: flex; align-items: center; padding: 2px; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-control); background: color-mix(in srgb, var(--ui-surface) 72%, transparent); backdrop-filter: blur(8px); }
.quick-zoom-controls button { display: grid; min-width: 24px; height: 24px; padding: 0 4px; place-items: center; border: 0; border-radius: var(--ui-radius-sm); color: var(--ui-ink); background: transparent; font-size: 15px; cursor: pointer; }
.quick-zoom-controls .quick-zoom-reset { min-width: 38px; font-size: 11px; font-variant-numeric: tabular-nums; }
.quick-zoom-controls button:hover:not(:disabled) { background: var(--ui-field); }
.quick-zoom-controls button:focus-visible { outline: 2px solid var(--ui-accent-ink); outline-offset: 1px; }
.quick-zoom-controls button:disabled { color: var(--ui-muted); opacity: .45; cursor: default; }
.quick-preview-stage { display: grid; position: relative; min-width: 0; min-height: 0; place-items: center; overflow: hidden; }
.quick-preview-stage > :is(img, video) { position: absolute; inset: 0; display: block; width: 100%; height: 100%; object-fit: contain; }
.quick-preview-stage.preview-image.is-zoomed { touch-action: none; cursor: grab; }
.quick-preview-stage.is-panning { cursor: grabbing; }
.quick-preview-stage .quick-preview-image { transform-origin: center; user-select: none; }
.quick-preview-stage audio { width: min(520px, 90%); }
.quick-failure { width: min(350px, 95%); display: grid; max-height: 100%; overflow: auto; gap: 10px; padding: 20px; color: var(--ui-ink); font-size: 14px; }
.quick-preview-empty { display: grid; justify-items: center; gap: 12px; max-width: 400px; padding: 28px; color: var(--ui-muted); text-align: center; }
.quick-preview-empty :deep(svg) { width: 38px; height: 38px; opacity: .65; }
.quick-preview-empty strong { color: var(--ui-ink); font-size: 14px; }
.quick-preview-empty p { margin: 0; font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.quick-preview-strip { display: flex; align-items: center; min-width: 0; background: var(--ui-surface); border-top: 1px solid var(--ui-stroke); }
.quick-history { display: flex; flex: 1; gap: 9px; min-width: 0; padding: 10px 14px; overflow-x: auto; }
.quick-result-actions { display: flex; align-items: center; gap: 6px; padding: 0 14px; border-left: 1px solid var(--ui-stroke); }
.quick-result-actions button { gap: 6px; }
.quick-result-actions .quick-result-reference { padding: 0 9px; }
.quick-preview-thumb { position: relative; display: grid; flex: none; width: 68px; height: 52px; padding: 0; place-items: center; overflow: hidden; border: 1px solid var(--ui-stroke); border-radius: 6px; background: var(--ui-surface); cursor: pointer; }
.quick-preview-thumb.selected { border-color: var(--ui-accent-ink); box-shadow: 0 0 0 1px var(--ui-accent-ink); }
.quick-preview-thumb :is(img, video) { width: 100%; height: 100%; object-fit: cover; }
.quick-preview-thumb-icon { color: var(--ui-muted); }
.quick-preview-thumb small { position: absolute; inset: auto 3px 3px auto; min-width: 16px; border-radius: 8px; color: white; background: var(--ui-danger); font-size: 10px; text-align: center; }
.quick-examples { display: grid; gap: 12px; max-width: 780px; width: 100%; max-height: 100%; overflow-y: auto; text-align: center; padding: 24px clamp(16px,4cqw,38px); }
.quick-examples h3 { color: var(--ui-ink); margin: 0; font-size: 21px; font-weight: 600; letter-spacing: -.025em; }
.quick-examples p { font-size: 13px; color: var(--ui-muted); margin: 0; line-height: 1.6; }
.quick-example-list { display: grid; gap: clamp(10px, 1.6cqw, 16px); grid-template-columns: repeat(3, minmax(0,1fr)); margin-top: 12px; }
.quick-example { display: flex; flex-direction: column; width: 100%; min-width: 0; color: var(--ui-ink); padding: 0; text-align: left; border-radius: 12px; border: 1px solid var(--ui-stroke); overflow: hidden; background: var(--ui-surface); font: inherit; white-space: normal; transition: border-color .14s, box-shadow .14s; }
.quick-example:hover { border-color: var(--studio-accent-border); box-shadow: var(--ui-shadow-floating); }
.quick-example img { display: block; width: 100%; height: auto; aspect-ratio: 1.45; object-fit: cover; }
.quick-example strong { display: flex; justify-content: space-between; gap: 5px; width: 100%; align-items: center; font-weight: 600; font-size: 14px; padding: 13px 13px 0; }
.quick-example svg { width: 15px; height: 15px; color: var(--ui-accent-ink); }
.quick-example span { margin: 6px 13px 14px; color: var(--ui-muted); font-size: 12px; line-height: 1.6; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
@container results (max-width: 580px) {
  .quick-result-video span { display: none; }
  .quick-example-list { grid-template-columns: 1fr; }
  .quick-example { display: grid; grid-template: auto 1fr / 31% 1fr; }
  .quick-example img { grid-row: 1 / -1; height: 100%; aspect-ratio: auto; min-height: 74px; max-height: 108px; }
  .quick-example strong { padding: 10px 12px 0; }
  .quick-example span { margin: 3px 12px 10px; }
}
@container results (max-width: 425px) {
  .quick-result-actions button span { display: none; }
  .quick-result-actions { gap: 4px; padding: 0 7px; }
  .quick-result-actions button { padding: 0 7px; }
  .quick-history { padding-inline: 9px; }
  .quick-examples { gap: 7px; }
  .quick-examples h3 { font-size: 17px; }
}
@container quick (max-width: 790px) {
  .quick-form { grid-template-columns: minmax(280px, 44%) minmax(0, 1fr); }
  .header-copy p, .quick-submit kbd { display: none; }
  .quick-switch .quick-kind[data-slot=button] { padding-inline: 5px; }
}
@container quick (max-width: 570px) {
  .quick-form { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(145px, 36%); }
  .quick-settings { border-inline-end: 0; border-bottom: 1px solid var(--ui-stroke); }
  .quick-header { padding-top: 10px; }
  .header-copy { display: none; }
  .quick-fields { padding-block: 12px; }
  .quick-field .quick-prompt { min-height: 85px; }
  .quick-footer { padding-block: 9px; }
  .quick-footer .quick-submit[data-slot=button] { height: 35px; }
  .quick-history { padding-block: 6px; }
  .quick-preview-thumb { width: 48px; height: 36px; }
  .quick-examples { padding-block: 10px; gap: 5px; }
  .quick-examples p, .quick-example span, .quick-example svg { display: none; }
  .quick-examples h3 { font-size: 14px; }
  .quick-example-list { grid-template-columns: repeat(3, minmax(0,1fr)); margin-top: 5px; }
  .quick-example { display: flex; flex-direction: column; }
  .quick-example img { min-height: 0; max-height: 12vh; aspect-ratio: 1.6; }
  .quick-example strong { padding: 6px 8px; font-size: 12px; }
}
</style>
