import type { CanvasNode } from '../document'
import type { CreativeCanvasAudioAsset } from '../contracts/creative-canvas-audio'
import type { CanvasVideoSettings, CreativeCanvasVideoJob } from '../contracts/creative-canvas-video'
import type { ImageLibraryEntry, ImageStudioGenerateRequest } from '../contracts/image-studio-types'

const repairNames = new Map([
  ['size', ['图片尺寸', 'image size']],
  ['quality', ['画质', 'quality']],
  ['negative_prompt', ['负面提示词', 'negative prompt']],
  ['output_format', ['输出格式', 'output format']],
  ['response_format', ['响应格式', 'response format']],
  ['duration', ['视频时长', 'video duration']],
  ['resolution', ['分辨率', 'resolution']],
  ['seed', ['随机种子', 'seed']],
  ['voice', ['音色', 'voice']],
])

export function automaticRepairLabel (fields: string[], zh: boolean) {
  const labels = [...new Set(fields)].map(field => repairNames.get(field)?.[zh ? 0 : 1]).filter(Boolean)
  if (!labels.length) return ''
  return zh ? '已自动修正并记住' + labels.join('、') : 'Automatically fixed and saved ' + labels.join(', ')
}

// A provider default means omitting the field. Choosing the studio's usual
// preset here would restore the exact option the provider rejected.
export function imageFormOptions (saved: Pick<ImageLibraryEntry, 'autoRepair' | 'quality' | 'outputFormat'>): Pick<ImageStudioGenerateRequest, 'quality' | 'outputFormat'> {
  return {
    quality: saved.autoRepair?.includes('quality') ? undefined : saved.quality ?? 'high',
    outputFormat: saved.autoRepair?.includes('output_format') ? undefined : saved.outputFormat ?? 'png',
  }
}

// The result may arrive after the user has edited the node. Compare each
// affected setting against what was sent and leave the rest of the draft alone.
export function applyImageCorrections (current: ImageStudioGenerateRequest, submitted: ImageStudioGenerateRequest, result?: ImageLibraryEntry) {
  const fields = result?.autoRepair
  if (!result || !fields?.length || current.providerId !== submitted.providerId || current.model !== submitted.model ||
      current.mode !== submitted.mode || result.providerId !== submitted.providerId || result.model !== submitted.model || result.mode !== submitted.mode) return
  if (fields.includes('size') && current.size === submitted.size && current.aspectRatio === submitted.aspectRatio) {
    current.size = result.size
    current.aspectRatio = result.aspectRatio
  }
  if (fields.includes('quality') && current.quality === submitted.quality) current.quality = result.quality
  if (fields.includes('negative_prompt') && current.negativePrompt === submitted.negativePrompt) current.negativePrompt = result.negativePrompt
  if (fields.includes('output_format') && current.outputFormat === submitted.outputFormat) current.outputFormat = result.outputFormat
}

export function applyVoiceCorrection (node: CanvasNode, submitted: string | undefined, asset: CreativeCanvasAudioAsset) {
  const saved = asset.generation
  if (asset.autoRepair === 'voice' && saved && node.jobId === asset.id && node.voice === submitted &&
      node.providerId === saved.providerId && node.model === saved.model) node.voice = saved.voice
}

export function applyVideoCorrection (node: CanvasNode, submitted: CanvasVideoSettings | undefined, job: CreativeCanvasVideoJob) {
  const field = job.autoRepair
  const saved = job.generation?.settings
  if (job.status !== 'success' || !field || !saved || !submitted || !node.video || node.jobId !== job.id ||
      node.providerId !== job.providerId || node.model !== job.model || node.video.mode !== submitted.mode ||
      saved.mode !== submitted.mode || node.video[field] !== submitted[field]) return
  node.video = { ...node.video, [field]: saved[field] }
}
