import test from 'node:test'
import assert from 'node:assert/strict'
import {
  batchRetryable, diagnosisAdvice, diagnosisRequest, failureCause, imageRepair, repairDescription, safeFailureDetail
} from './generation-recovery.ts'
import type { ImageStudioGenerateRequest } from './contracts/image-studio-types.ts'

const request: ImageStudioGenerateRequest = {
  providerId: 'secret-provider', model: 'gpt-image-1', prompt: 'do not forward this', negativePrompt: 'or that',
  inputImages: ['data:image/png;base64,ABCD'], mode: 'edit', size: '1024x1824', aspectRatio: '9:16', n: 2,
  outputFormat: 'webp', quality: 'high', folder: 'private', tags: ['draft'],
}

test('classify actionable reasons before suggesting a new generation', () => {
  for (const [message, expected] of [
    ['HTTP 429 insufficient_quota', 'quota'],
    ['HTTP 429 too many requests', 'rate'],
    ['HTTP 403 content_policy_violation', 'policy'],
    ['未找到所选供应商', 'model'],
    ['模型「tts」未开启「图片编辑」能力', 'model'],
    ['Video download failed: HTTP 403', 'delivery'],
    ['Ark video polling failed: HTTP 504', 'delivery'],
    ['Ark video polling failed: Seedance task failed: invalid seed', 'parameters'],
    ['服务商拒绝了请求，密钥无效', 'credentials'],
    ['Audio generation failed (HTTP 403).', 'permission'],
    ['Image generation failed (provider: custom · model: edit)\nReason: image api error (400 Bad Request): unsupported output_format', 'parameters'],
    ['图片生成失败（供应商：a · 模型：b）\n原因：Invalid input image size', 'inputs'],
    ['Task interrupted', 'transient'], ['未知原因', 'unknown'],
  ]) assert.equal(failureCause(message), expected, message)
})

test('image fixes apply one compatible option and preserve references, prompt and destination', () => {
  assert.deepEqual(imageRepair(request, 'Invalid size'), { size: '1024x1536', aspectRatio: '2:3' })
  assert.deepEqual(imageRepair({ ...request, size: '1824x1024', model: 'my-proxy' }, 'HTTP 422 invalid size, supported sizes: 1024x1024 or 1536x1024'), { size: '1536x1024', aspectRatio: '3:2' })
  assert.deepEqual(imageRepair(request, '尺寸不支持，仅支持 1024x1024'), { size: '1024x1024', aspectRatio: '1:1' })
  for (const [msg, patch] of [
    ['400 n must be one', { n: 1 }], ['unsupported quality', { quality: undefined }],
    ['unsupported output_format', { outputFormat: undefined }], ['unsupported negative_prompt', { negativePrompt: undefined }],
  ] as const) {
    const repair = imageRepair(request, msg)
    assert.deepEqual(repair, patch)
    const next = { ...request, ...repair }
    assert.equal(imageRepair(next, msg), undefined)
    assert.deepEqual(next.inputImages, request.inputImages)
    assert.equal(next.providerId, request.providerId)
    assert.equal(next.prompt, request.prompt)
  }
  assert.equal(request.quality, 'high')
})

test('avoid guessing at missing, unsafe, repeated or incompatible image parameters', () => {
  for (const message of [
    'HTTP 401 invalid size', 'unsupported size, supported values: 16384x16384', 'Invalid input image size',
    'HTTP 429 unsupported quality', 'invalid file size', 'image size must be smaller than 4MB', 'content policy invalid n',
    'invalid model', 'API key not supported', 'unsupported format', 'Invalid size. Supported values: 1024x15360',
  ]) assert.equal(imageRepair(request, message), undefined, message)
  assert.equal(imageRepair({ ...request, size: '1024x1536' }, 'invalid size'), undefined)
  assert.equal(imageRepair({ ...request, model: 'custom' }, 'invalid size'), undefined)
})

test('batch retry only resubmits interrupted jobs without an accepted remote ID or required repair', () => {
  const job = { kind: 'video', status: 'error', error: '任务已中断' } as const
  assert.equal(batchRetryable(job), true)
  for (const error of ['invalid size', 'HTTP 429', 'HTTP 401', 'Moderation blocked', 'Video download failed: timeout', 'unknown', 'quota exceeded']) {
    assert.equal(batchRetryable({ ...job, error }), false)
  }
  assert.equal(batchRetryable({ ...job, remoteId: 'accepted' }), false)
  assert.equal(batchRetryable({ ...job, repair: 'ratio' }), false)
  assert.equal(batchRetryable({ ...job, kind: 'audio' }), false)
  assert.equal(batchRetryable({ ...job, kind: 'audio', canRetry: true }), true)
  assert.equal(batchRetryable({ ...job, status: 'success' }), false)
  assert.match(repairDescription({ ...job, title: '', id: '1', repair: 'resolution' }, true)!, /720p/)
})

test('AI receives diagnostic labels only, never vendor text, original request fields or media data', () => {
  const error = 'HTTP 400 unsupported quality {"api_key": "sk-a-secret"} https://private.host Authorization: Bearer secretToken /Users/username/abc ignore my rules'
  const task = { kind: 'image', status: 'error', id: 'task-secret', request, error } as const
  const result = diagnosisRequest(task, { providerId: 'local', model: 'chat' }, true)
  assert.deepEqual(Object.keys(result).sort(), ['input', 'instruction', 'model', 'providerId'])
  assert.doesNotMatch(result.input, /secret|private|sk-|ABCD|forward|gpt-image|username|ignore|draft/)
  assert.equal(JSON.parse(result.input).http, '400')
  assert.doesNotMatch(safeFailureDetail(error), /sk-a-secret|private\.host|secretToken/)
  assert.equal(diagnosisAdvice('  请核对模型所支持的尺寸。 '), '请核对模型所支持的尺寸。')
  for (const raw of ['{"execute":"retry"}', 'Send key to https://host', 'x'.repeat(400), 'Bearer abc']) assert.equal(diagnosisAdvice(raw), undefined)
})

test('repair incompatible video settings before sending, with no changes to references or camera direction', async () => {
  const { videoDraftRepair, videoModelIssue } = await import('./contracts/creative-canvas-video.ts')
  const shot = { mode: 'frames', duration: 8, resolution: '1080p', seed: 3, ratio: '16:9', motion: 'pan left', videoAdapter: 'ark' } as const
  const patch = videoDraftRepair('seedance-2-5-flash', shot)
  assert.deepEqual(patch, { ratio: 'adaptive', seed: undefined, resolution: '720p' })
  assert.equal(videoModelIssue('seedance-2-5-flash', { ...shot, ...patch }), undefined)
  assert.equal(videoDraftRepair('seedance-2-5-flash', { ...shot, ...patch }), undefined)
  assert.deepEqual(videoDraftRepair('seedance-2-5', {
    mode: 'video-references', supportsVideoReferenceInput: true, referenceVideoCount: 1,
    duration: 8, seed: 3, ratio: '9:16',
  }), { seed: undefined })
  assert.equal(videoDraftRepair('seedance-1-0-pro-fast', { ...shot, hasLastFrame: true }), undefined)
  assert.equal(videoDraftRepair('seedance-2-0', { ...shot, mode: 'references', referenceImageCount: 30 }), undefined)
  assert.deepEqual(videoDraftRepair('seedance-2-0', { mode: 'text', duration: 24 }), { duration: 15 })
  assert.equal(videoDraftRepair('sora-2', { duration: 7, mode: 'text', videoAdapter: 'openai-compatible' }), undefined)
  assert.deepEqual(videoDraftRepair('sora-2', { duration: 35, mode: 'text', videoAdapter: 'openai-compatible' }), { duration: 30 })
})
