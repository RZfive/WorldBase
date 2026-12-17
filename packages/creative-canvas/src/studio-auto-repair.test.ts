import test from 'node:test'
import assert from 'node:assert/strict'
import { createNode } from './document.ts'
import type { ImageLibraryEntry, ImageStudioGenerateRequest } from './contracts/image-studio-types.ts'
import type { CreativeCanvasVideoJob } from './contracts/creative-canvas-video.ts'
import { applyImageCorrections, applyVideoCorrection, applyVoiceCorrection, automaticRepairLabel, imageFormOptions } from './ui/studio-auto-repair.ts'

const target = { providerId: 'studio', model: 'model' }
const submitted: ImageStudioGenerateRequest = {
  ...target, mode: 'edit', size: '1920x1080', aspectRatio: '16:9', inputImages: ['a'], n: 2,
  prompt: 'Ocean', negativePrompt: 'Sun', outputFormat: 'webp', quality: 'high',
}
const result: ImageLibraryEntry = {
  ...target, id: 'a', fileName: 'a.png', createdAt: '', mode: 'edit', size: '1536x1024',
  aspectRatio: '3:2', prompt: 'Ocean', autoRepair: ['size', 'quality', 'negative_prompt', 'output_format', 'response_format'],
}

test('a repair notice lists only known fields, once each, in the selected language', () => {
  assert.equal(automaticRepairLabel(['voice', 'voice', 'private error'], true), '已自动修正并记住音色')
  assert.equal(automaticRepairLabel(['seed', 'resolution', 'duration'], false), 'Automatically fixed and saved seed, resolution, video duration')
  assert.equal(automaticRepairLabel(result.autoRepair!, true), '已自动修正并记住图片尺寸、画质、负面提示词、输出格式、响应格式')
  assert.equal(automaticRepairLabel(['__proto__', 'token'], false), '')
})

test('image results restore only corrected fields, including omitted options, on the original request', () => {
  const current = { ...submitted }
  applyImageCorrections(current, submitted, result)
  assert.deepEqual(current, {
    ...submitted, size: result.size, aspectRatio: result.aspectRatio, quality: undefined, outputFormat: undefined, negativePrompt: undefined,
  })
  const edited = { ...submitted, aspectRatio: '9:16', quality: 'low' as const, negativePrompt: 'Rain' }
  applyImageCorrections(edited, submitted, result)
  assert.deepEqual(edited, { ...submitted, aspectRatio: '9:16', quality: 'low', negativePrompt: 'Rain', outputFormat: undefined })
  for (const change of [{ providerId: 'different' }, { model: 'changed' }, { mode: 'generate' as const }]) {
    const different = { ...submitted, ...change }
    applyImageCorrections(different, submitted, result)
    assert.deepEqual(different, { ...submitted, ...change })
  }
})

test('reopening a preview keeps provider defaults for rejected options and studio presets for legacy images', () => {
  assert.deepEqual(imageFormOptions(result), { quality: undefined, outputFormat: undefined })
  assert.deepEqual(imageFormOptions({}), { quality: 'high', outputFormat: 'png' })
  assert.deepEqual(imageFormOptions({ ...submitted, autoRepair: ['quality'] }), { quality: undefined, outputFormat: 'webp' })
  assert.deepEqual(imageFormOptions({ ...submitted, autoRepair: ['output_format'] }), { quality: 'high', outputFormat: undefined })
})

test('video settings change only for a matching successful job and an unedited field', () => {
  const settings = { mode: 'text' as const, duration: 10, motion: 'Pan', seed: 4, resolution: '1080p' as const, ratio: '9:16' as const, generateAudio: true }
  const node = createNode('video', 'Shot', { x: 0, y: 0 }, { ...target, jobId: 'job', video: { ...settings, motion: 'Zoom' } })
  const job: CreativeCanvasVideoJob = {
    ...target, id: 'job', projectId: 'p', nodeId: node.id, status: 'success', autoRepair: 'duration',
    generation: { prompt: 'Ocean', settings: { mode: 'text', duration: 5 } },
  }
  for (const change of [{ id: 'other' }, { status: 'running' as const }, { status: 'error' as const }, { providerId: 'other' }]) {
    applyVideoCorrection(node, settings, { ...job, ...change })
    assert.equal(node.video?.duration, 10)
  }
  applyVideoCorrection(node, settings, job)
  assert.deepEqual(node.video, { ...settings, duration: 5, motion: 'Zoom' })
  node.video!.duration = 8
  applyVideoCorrection(node, settings, job)
  applyVideoCorrection(node, settings, { ...job, autoRepair: 'seed' })
  assert.deepEqual(node.video, { ...settings, duration: 8, seed: undefined, motion: 'Zoom' })
})

test('speech accepts a provider-selected voice without resetting later edits or other jobs', () => {
  const node = createNode('audio', 'Voice', { x: 0, y: 0 }, { ...target, jobId: 'job', voice: 'unknown' })
  const asset = { id: 'job', title: 'Voice', src: 'a', autoRepair: 'voice' as const, generation: { ...target, voice: '', text: 'Hi' } }
  applyVoiceCorrection(node, 'unknown', { ...asset, id: 'old' })
  assert.equal(node.voice, 'unknown')
  applyVoiceCorrection(node, 'unknown', asset)
  assert.equal(node.voice, '')
  node.voice = 'nova'
  applyVoiceCorrection(node, 'unknown', asset)
  assert.equal(node.voice, 'nova')
})
