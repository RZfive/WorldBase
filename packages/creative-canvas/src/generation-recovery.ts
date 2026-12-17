import type { ImageStudioGenerateRequest, ImageStudioTask, StudioMediaTask } from './contracts/image-studio-types'
import type { CanvasTextRequest } from './contracts/creative-canvas-text'

export type RecoveryKind = 'image' | StudioMediaTask['kind']
export type FailedGeneration = (Pick<ImageStudioTask, 'id' | 'error' | 'request' | 'status'> & { kind: 'image' }) | StudioMediaTask

// Classify locally even if the language model is also unavailable. Provider
// responses may contain several errors, e.g. a quota error with status 429.
const causes = {
  delivery: [/download failed|polling failed(?!: .+? task fail)|download.*expired|下载失败|轮询失败|returned no images|parse image response|without image entries|invalid (audio|video) (data|response)/i,
    '结果获取失败，请先在服务商处确认任务是否已完成。重新生成可能重复计费。', 'Check for a completed result at the provider first. Generating again may cost extra.'],
  policy: [/content[_ -]?(policy|filter|moderation)|safety[_ -]?(system|filter|violation)|moderation_blocked|敏感内容|内容审核|安全审核|违规/i,
    '内容未通过审核。请按服务商的内容要求修改文案或参考素材。', 'Content review failed. Check the prompt and references against the provider’s policy.'],
  quota: [/insufficient[_ -]?(quota|balance|credit)|billing|exceeded.*quota|quota.*exceed|payment required|\b402\b|余额|欠费|额度不足|配额耗尽/i,
    '账户余额或额度不足。请确认套餐和可用额度后再试。', 'Check your plan, balance and available quota before retrying.'],
  credentials: [/\b401\b|unauthori[sz]ed|authentication|api[ _-]?key|invalid[_ -]?token|凭证|密钥|鉴权|认证失败/i,
    '身份验证失败。请检查所选服务商的密钥是否填写正确、仍然有效。', 'Authentication failed. Check that the selected provider has a valid API key.'],
  permission: [/\b403\b|forbidden|permission denied|access denied|无权|权限不足|未授权|未开通/i,
    '当前账户没有访问权限。请检查模型授权和服务区域。', 'Access denied. Check model permissions and service region.'],
  rate: [/\b429\b|too many (?:requests|speech jobs|concurrent)|rate[_ -]?limit|throttl|限流|频率|过于频繁|并发/i,
    '请求过于频繁。先等待当前任务完成，或调低队列并发数。', 'Rate limited. Wait for active jobs to finish or reduce queue concurrency.'],
  transient: [/\b(408|50[0-9]|52[0-9])\b|timed? ?out|timeout|overloaded|network|fetch failed|failed to fetch|econn|socket|^(?:image generation |video |speech )?request failed$|interrupted|temporarily unavailable|中断|网络|超时|服务繁忙/i,
    '连接中断或服务暂时不可用。先确认服务商没有在处理原任务，再重试。', 'The connection or service was interrupted. Check that the original job is no longer running before retrying.'],
  inputs: [/\b413\b|input image|source image|reference (image|video)|first frame|last frame|input file|payload too large|integrity check|file size|image file|missing asset|参考[图视素]|首帧|尾帧|文件大小|素材不可用/i,
    '请检查输入素材是否可读、数量和文件大小是否符合模型要求。', 'Check that the input files are available and within the model’s count and size limits.'],
  model: [/\b(404|405)\b|model[_ -]?not[_ -]?found|invalid[_ -]?model|model.{0,60}(?:not (?:enabled|available|configured)|does not exist|capabilit|disabled)|unsupported model|does not support image editing|provider.*(?:disabled|not found|not configured|missing|settings|url)|base[_ ]?url|endpoint|protocol|未找到所选供应商|未开启.*能力|生成模型|模型.*(?:不存在|不可用|未启用)/i,
    '请在模型服务里核对模型 ID、用途、接口协议和地址。', 'Check the model ID, media capabilities, protocol and endpoint in Model Providers.'],
  parameters: [/\b(400|422)\b|invalid|unsupported|not support|parameter|duration|resolution|speaker|voice|size|quality|不支持|无效|参数|音色|分辨率|尺寸|时长/i,
    '服务商未接受这组参数。请按模型支持的范围调整后再试。', 'The provider rejected these settings. Check the model’s supported options.'],
  unknown: [/.*/, '未能确定原因。请先核对服务商的任务记录，再决定是否重新生成。', 'Cause unclear. Check the provider’s job history before generating again.'],
} as const
export type GenerationCause = keyof typeof causes

export function failureCause (error = ''): GenerationCause {
  const text = error.slice(0, 6000).replace(/^.*?\n(?:Reason:|原因：)/i, '')
  return (Object.keys(causes) as GenerationCause[]).find(key => causes[key][0].test(text)) ?? 'unknown'
}

export function failureHelp (cause: GenerationCause, zh: boolean) {
  return causes[cause][zh ? 1 : 2]
}

// A batch action must not resubmit invalid requests, repair parameters
// silently, or start a second render after a download failure.
export function batchRetryable (item: { kind: RecoveryKind; status: string; error?: string; canRetry?: boolean; repair?: string; remoteId?: string }) {
  return item.status === 'error' && !item.repair && !item.remoteId && (item.kind !== 'audio' || item.canRetry === true) &&
    failureCause(item.error) === 'transient'
}

type ImagePatch = Partial<Pick<ImageStudioGenerateRequest, 'size' | 'aspectRatio' | 'n' | 'quality' | 'outputFormat' | 'negativePrompt'>>
const sizes = { '1024x1024': '1:1', '1536x1024': '3:2', '1024x1536': '2:3' } as const

export function imageRepair (request: ImageStudioGenerateRequest, error = ''): ImagePatch | undefined {
  if (failureCause(error) !== 'parameters') return
  const text = error.slice(0, 6000).toLowerCase()
  if (!/invalid|unsupported|not support|unknown|unexpected|must (?:be|have)|only support|allowed|不支持|无效|必须|仅支持|不合法/.test(text)) return
  if (/\bsize\b|dimensions|image_size|分辨率|尺寸/.test(text) && !/batch[_ ]size|file[_ ]size|payload|mb\b|bytes|minimum pixel/.test(text)) {
    const [width, height] = request.size.split('x').map(Number)
    const preferred = width > height ? '1536x1024' : width < height ? '1024x1536' : '1024x1024'
    // Only use known sizes. An arbitrary provider response cannot invent
    // huge dimensions, change providers or replace the original media.
    const offered = text.split(/supported (?:values|sizes)|must be one of|allowed values|仅支持|支持的尺寸/).at(-1)!
    const explicit = offered !== text
    if (!explicit && !/(?:^|\/)gpt-image-/i.test(request.model)) return
    const listed: string[] = offered.match(/\d+x\d+/g) ?? []
    const candidates = (Object.keys(sizes) as (keyof typeof sizes)[]).filter(size => !explicit || listed.includes(size))
    const size = candidates.includes(preferred) ? preferred : candidates.find(value => value === '1024x1024')
    if (size && size !== request.size) return { size, aspectRatio: sizes[size] }
  }
  if ((request.n ?? 1) > 1 && /\bn\b|batch[_ ]size|number of images|张数|数量/.test(text)) return { n: 1 }
  if (request.outputFormat && /output[_ ]?format|输出格式/.test(text)) return { outputFormat: undefined }
  if (request.quality && /\bquality\b|画质/.test(text)) return { quality: undefined }
  if (request.negativePrompt && /negative[_ ]?prompt|负面提示词/.test(text)) return { negativePrompt: undefined }
}

export function repairDescription (item: FailedGeneration, zh: boolean): string | undefined {
  if (item.kind === 'image') {
    const patch = imageRepair(item.request, item.error)
    if (!patch) return
    if (patch.size) return zh ? `将尺寸调整为 ${patch.size}（${patch.aspectRatio}）` : `Resize to ${patch.size} (${patch.aspectRatio})`
    if (patch.n) return zh ? '本次只生成 1 张图' : 'Generate one image'
    if ('quality' in patch) return zh ? '使用模型默认画质' : 'Use default quality'
    if ('outputFormat' in patch) return zh ? '使用模型默认输出格式' : 'Use the default output format'
    return zh ? '本次省略不支持的负面提示词' : 'Omit the unsupported negative prompt'
  }
  if (!item.repair) return
  const copy = {
    voice: ['使用默认音色', 'Use the default voice'],
    duration: ['改用兼容的默认时长', 'Use a compatible default duration'],
    resolution: ['将分辨率调整为 720p', 'Set resolution to 720p'],
    ratio: ['恢复默认画面比例', 'Use the default aspect ratio'],
    seed: ['恢复默认随机种子', 'Use the default seed'],
    generateAudio: ['恢复模型默认声音设置', 'Use the default soundtrack setting'],
  }
  return copy[item.repair][zh ? 0 : 1]
}

// Never forward raw provider text, model IDs, file names, credentials, prompts
// or references to the language model. Only literal, local diagnostic labels.
export function diagnosisRequest (task: FailedGeneration | { kind: RecoveryKind; error: string }, model: Pick<CanvasTextRequest, 'providerId' | 'model'>, zh: boolean): CanvasTextRequest {
  const error = (task.error ?? '').slice(0, 6000)
  const signals = {
    voice: /voice|speaker|音色/i, size: /size|dimensions|尺寸/i, duration: /duration|时长/i,
    resolution: /resolution|分辨率/i, model: /model|模型/i, endpoint: /endpoint|protocol|base_url|接口|协议/i,
    timeout: /timed? ?out|超时/i, quota: /quota|额度/i, reference: /reference|参考/i, missing: /missing|required|缺少/i,
    unsupported: /not support|unsupported|不支持/i, network: /fetch|network|econn|网络/i, region: /region|区域/i,
    decoding: /parse|decode|malformed|解析/i, storage: /disk|enospc|磁盘/i,
  }
  return {
    providerId: model.providerId, model: model.model,
    instruction: 'Help a media creator troubleshoot a failed generation. Based only on the diagnostic labels, suggest the most useful next check and why. Be candid about uncertainty. No links, code, credentials, bypasses, invented provider details or automatic retries. Return only plain text, ' + (zh ? 'in Chinese, 90 Chinese characters maximum.' : 'in English, 45 words maximum.'),
    input: JSON.stringify({
      kind: task.kind, cause: failureCause(error), http: /\b([45]\d\d)\b/.exec(error)?.[1],
      signals: Object.entries(signals).filter(([, pattern]) => pattern.test(error)).map(([label]) => label),
      ...('request' in task ? { editing: task.request.mode === 'edit', multiple: (task.request.n ?? 1) > 1 } : {}),
      availableFix: 'id' in task ? repairDescription(task, false) : undefined,
    }),
  }
}

export function diagnosisAdvice (raw: string): string | undefined {
  const text = raw.trim().replace(/\s+/g, ' ')
  if (!text || text.length > 360 || /(?:https?:|www\.|\b(?:sk-|Bearer\b)|[<>{}`]|发送密钥|提供密钥)/i.test(text)) return
  return text
}

export function safeFailureDetail (message = '') {
  return message.replace(/bearer\s+[^\s"',}]+/gi, '…').replace(/(?:https?:\/\/|data:)[^\s"']+/gi, '…')
    .replace(/(?:bearer\s+|sk-|(?:authorization|api[ _-]?key|token|password|secret|密钥)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '…')
    .replace(/[\w+/=-]{48,}/g, '…').slice(0, 1000)
}
