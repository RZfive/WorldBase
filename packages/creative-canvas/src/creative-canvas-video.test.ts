import assert from 'node:assert/strict'
import test from 'node:test'
import { generationModels } from './contracts/generation-models.ts'
import {
  MAX_VIDEO_REFERENCE_IMAGES,
  MAX_VIDEO_REFERENCE_VIDEOS,
  maxVideoDuration,
  maxVideoReferenceImages,
  maxVideoReferenceVideos,
  normalizeVideoSettings,
  supportsOmniReferenceTaskType,
  videoModelIssue
} from './contracts/creative-canvas-video.ts'

const seedance20 = 'doubao-seedance-2-0-260128'
const seedance25 = 'doubao-seedance-2-5-260628'

test('MaaSWan applies HappyWan settings per video model without changing the saved protocol', () => {
  const provider = {
    id: 'gateway', name: 'Gateway', baseUrl: 'https://www.maaswan.cn/v1/',
    videoAdapter: 'openai-compatible' as const,
    models: ['happywan', 'happywan-prime', 'other'],
    modelCapabilities: {
      happywan: { videoGeneration: true }, 'happywan-prime': { videoGeneration: true }, other: { videoGeneration: true }
    }
  }
  const options = generationModels([provider], 'videoGeneration')
  assert.deepEqual(options.map(o => o.videoAdapter), ['maaswan-happywan', 'maaswan-happywan', 'openai-compatible'])
  assert.equal(provider.videoAdapter, 'openai-compatible')
  const { model, videoAdapter } = options[0]
  assert.equal(maxVideoDuration(model, videoAdapter), 30)
  assert.equal(videoModelIssue(model, {
    videoAdapter, mode: 'frames', duration: 5, ratio: '1:1', resolution: '1080p', hasLastFrame: true, generateAudio: false
  }), undefined)
  assert.match(videoModelIssue(model, { videoAdapter, mode: 'video-references' }) ?? '', /video references/)
  assert.match(videoModelIssue(model, { videoAdapter, seed: 1 }) ?? '', /seed/)
  assert.match(videoModelIssue(model, { videoAdapter, duration: -1 }) ?? '', /fixed duration/)
  assert.equal(generationModels([{ ...provider, videoAdapter: 'new-api' }], 'videoGeneration')[0].videoAdapter, 'new-api')
})

test('video input limits are model-specific instead of fixed UI caps', () => {
  assert.equal(maxVideoReferenceImages(seedance20), 9)
  assert.equal(maxVideoReferenceImages(seedance25), MAX_VIDEO_REFERENCE_IMAGES)
  assert.equal(maxVideoReferenceVideos(seedance20), 3)
  assert.equal(maxVideoReferenceVideos(seedance25), MAX_VIDEO_REFERENCE_VIDEOS)
  assert.equal(maxVideoDuration(seedance20), 15)
  assert.equal(maxVideoDuration(seedance25), 30)
  assert.equal(maxVideoDuration('doubao-seedance-2-5-flash-260128'), 30)
  assert.equal(supportsOmniReferenceTaskType(seedance20), false)
  assert.equal(supportsOmniReferenceTaskType(seedance25), true)
})

test('video-reference task options validate model support, mode and compatible values', () => {
  assert.match(videoModelIssue(seedance20, {
    mode: 'video-references', referenceVideoCount: 4, supportsVideoReferenceInput: true
  }) ?? '', /at most 3 reference videos/)
  assert.match(videoModelIssue(seedance25, {
    mode: 'video-references', referenceVideoCount: 1, supportsVideoReferenceInput: false
  }) ?? '', /not enabled for video-reference input/)
  assert.match(videoModelIssue(seedance25, {
    mode: 'video-references', referenceVideoCount: 11, supportsVideoReferenceInput: true
  }) ?? '', /at most 10 reference videos/)
  assert.match(videoModelIssue(seedance25, {
    mode: 'video-references', duration: -1, referenceTaskType: 'edit', ratio: '16:9', supportsVideoReferenceInput: true
  }) ?? '', /requires adaptive ratio/)
  assert.equal(videoModelIssue(seedance25, {
    mode: 'video-references', duration: -1, referenceTaskType: 'edit', ratio: 'adaptive', referenceVideoCount: 1,
    supportsVideoReferenceInput: true
  }), undefined)
  assert.match(videoModelIssue(seedance20, {
    mode: 'video-references', duration: -1, supportsVideoReferenceInput: true
  }) ?? '', /does not support automatic reference duration/)
  assert.match(videoModelIssue(seedance25, {
    mode: 'video-references', duration: -1, referenceTaskType: 'edit', ratio: 'adaptive',
    supportsVideoReferenceInput: true
  }) ?? '', /requires at least one reference video/)
})

test('video settings retain automatic duration and typed reference-task selection', () => {
  assert.deepEqual(normalizeVideoSettings({
    mode: 'video-references', duration: -1, referenceTaskType: 'edit', ratio: 'adaptive'
  }), {
    mode: 'video-references', duration: -1, referenceTaskType: 'edit',
    ratio: 'adaptive', resolution: undefined, seed: undefined, generateAudio: undefined
  })
  assert.equal(normalizeVideoSettings({ mode: 'video-references', duration: -1, referenceTaskType: 'unknown' }), undefined)
})
