import { createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { chooseRepair } from './ai/repair-advisor.js'
import { clearModelFailure, recordModelFailure } from './ai/model-calibration.js'
import { ConfirmedRepairs, repairFingerprint, unacceptedParameters } from './creative-canvas-repairs.js'
import {
  CREATIVE_CANVAS_AUDIO_CHANNELS, CREATIVE_CANVAS_AUDIO_SCHEME, STUDIO_SPEECH_TEXT_LIMIT, defaultStudioSpeechVoice
} from '../../src/shared/creative-canvas-audio.js'
import { enabledGenerationProviders, generationApiBaseUrl, hasGenerationCapability, isArkAgentPlanBaseUrl, resolveModelAudioAdapter } from '../../src/shared/generation-models.js'
import type { AudioGenerationAdapter, GenerationCapabilities } from '../../src/shared/generation-models.js'
import type { CreativeCanvasAudioAsset, CreativeCanvasAudioGeneration, CreativeCanvasAudioJob, CreativeCanvasAudioLibrary, CreativeCanvasAudioRequest } from '../../src/shared/creative-canvas-audio.js'

const ASSET_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const MAX_AUDIO_BYTES = 24 * 1024 * 1024
const MAX_RUNNING = 3
const MAX_RECENT_JOBS = 100

interface SpeechProvider {
  id: string
  baseUrl: string
  apiKey: string
  models: string[]
  apiProtocol?: string
  detectedApiProtocol?: SpeechProvider['apiProtocol']
  audioAdapter?: AudioGenerationAdapter
  modelCapabilities?: Record<string, GenerationCapabilities>
}

export function studioSpeechEndpoint (baseUrl: string, adapter?: AudioGenerationAdapter) {
  if (adapter === 'ark-agent-plan') return new URL('https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional')
  const url = generationApiBaseUrl(baseUrl)
  if (!url) {
    throw new Error('Use an HTTPS provider URL or a local HTTP provider for speech.')
  }
  url.pathname += '/audio/speech'
  return url
}

export function validateSpeechRequest (raw: unknown, providers: SpeechProvider[]) {
  const request = raw as Partial<CreativeCanvasAudioRequest> | null
  if (!request || typeof request.id !== 'string' || !ASSET_ID.test(request.id)) throw new Error('Invalid audio job ID.')
  if (typeof request.model !== 'string' || !request.model || request.model.length > 256) throw new Error('Select a supported speech model.')
  if (typeof request.text !== 'string' || !request.text.trim() || request.text.length > STUDIO_SPEECH_TEXT_LIMIT) {
    throw new Error(`Narration must be between 1 and ${STUDIO_SPEECH_TEXT_LIMIT} characters.`)
  }
  const model = request.model
  const provider = providers.find(item => item.id === request.providerId && item.models.includes(model))
  const apiKey = provider?.apiKey?.trim()
  if (!provider || !apiKey || /\s/.test(apiKey)) throw new Error('Configure a speech provider and API key.')
  const adapter = resolveModelAudioAdapter(provider, model)
  if (!adapter) throw new Error('Select a speech protocol in provider settings.')
  if (adapter === 'ark-agent-plan' && !isArkAgentPlanBaseUrl(provider.baseUrl)) {
    throw new Error('Ark Agent Plan TTS requires a Volcengine Ark /api/plan/vN provider URL.')
  }
  const voice = typeof request.voice === 'string' ? request.voice.trim() : ''
  if (voice.length > 128 || /[\u0000-\u001f\u007f]/.test(voice)) {
    throw new Error('Voice name or ID must be 128 characters or fewer and contain no control characters.')
  }
  if (!hasGenerationCapability(request.model, 'audioGeneration', provider.modelCapabilities?.[request.model])) throw new Error('Enable audio generation for this model in provider settings.')
  const folder = typeof request.folder === 'string' ? request.folder.trim() : ''
  if (request.folder !== undefined && (typeof request.folder !== 'string' || folder.length > 160 || /[\u0000-\u001f\u007f]/.test(folder))) {
    throw new Error('Invalid project folder.')
  }
  return {
    id: request.id, providerId: provider.id, text: request.text.trim(), model: request.model, voice,
    title: typeof request.title === 'string' ? request.title.trim().slice(0, 160) : '',
    folder: folder || undefined,
    adapter, url: studioSpeechEndpoint(provider.baseUrl, adapter), apiKey
  }
}

type SpeechRequest = ReturnType<typeof validateSpeechRequest>

class RetryableSpeechError extends Error {
  readonly voice?: string
  readonly rejected: boolean
  constructor (message: string, voice?: string, rejected = false) {
    super(message)
    this.voice = voice
    this.rejected = rejected
  }
}

function speechRejection (request: SpeechRequest, message: string, detail: string, rejected = false) {
  const reason = detail.replaceAll(request.apiKey, '').replaceAll(request.text, '').replaceAll('_', ' ')
  if (!/\b(?:voice|speaker)\b|音色|发音人/i.test(reason) ||
      /unauthorized|forbidden|permission|quota|api[- ]?key|鉴权|权限|余额/i.test(reason) ||
      !/invalid|unknown|unsupported|unexpected|not (?:supported|allowed|valid|found)|does not (?:exist|support)|mismatch|required|must be|should be|不支持|无效|不存在|不匹配|必填|不能为空|错误/i.test(reason)) {
    return new Error(message)
  }
  const unsupportedField = /(?:unknown|unsupported|unexpected) (?:parameter|field|argument)|不支持.{0,10}参数/i.test(reason)
  const voice = unsupportedField ? '' : defaultStudioSpeechVoice(request.model, request.adapter)
  return voice !== request.voice && (voice || unsupportedField)
    ? new RetryableSpeechError(message, voice, rejected) : new Error(message)
}

// Inspect a bounded error response locally. Its contents can echo narration or
// credentials and must never be attached to the queue or sent over IPC.
async function speechErrorDetail (response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return
  try {
    const decoder = new TextDecoder()
    let text = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.byteLength > 16_384 || text.length + value.byteLength > 16_384) return
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    const result = JSON.parse(text)
    const failure = result?.error ?? result
    if (typeof failure?.param === 'string' && !/^(?:req_params\.)?(?:voice|speaker)(?:_id)?$/i.test(failure.param)) return
    const detail = typeof failure === 'string' ? failure :
      [failure?.param, failure?.code, failure?.message, failure?.msg].filter(value => typeof value === 'string').join(' ')
    return { detail, rejected: unacceptedParameters(response, result) }
  } catch { return } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function speechLogId (response: Response, request: SpeechRequest) {
  const id = response.headers.get('x-tt-logid')
  return id && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !id.includes(request.apiKey) && !id.includes(request.text) ? `, logid ${id}` : ''
}

export async function synthesizeSpeech (request: SpeechRequest, fetcher: typeof fetch = fetch) {
  let response: Response
  const arkAgentPlan = request.adapter === 'ark-agent-plan'
  try {
    response = await fetcher(request.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90_000),
      headers: arkAgentPlan
        ? {
            'Content-Type': 'application/json',
            'X-Api-Key': request.apiKey,
            'X-Api-Resource-Id': 'seed-tts-2.0',
            'X-Control-Require-Usage-Tokens-Return': '*'
          }
        : { Authorization: `Bearer ${request.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(arkAgentPlan
        ? {
            req_params: {
              text: request.text,
              ...(request.voice ? { speaker: request.voice } : {}),
              audio_params: { format: 'mp3', sample_rate: 24_000, enable_timestamp: false }
            }
          }
        : {
            model: request.model,
            ...(request.voice ? { voice: request.voice } : {}),
            input: request.text,
            response_format: 'mp3'
          })
    })
  } catch {
    throw new RetryableSpeechError('Could not reach the speech provider or the request timed out.')
  }
  if (!response.ok) {
    const service = arkAgentPlan ? 'Ark Agent Plan TTS' : request.adapter === 'new-api' ? 'New API speech' : 'Speech'
    const message = `${service} generation failed (HTTP ${response.status}${speechLogId(response, request)}).`
    if (response.status === 400 || response.status === 422) {
      const failure = await speechErrorDetail(response)
      const detail = failure?.detail ?? ''
      const diagnosis = speechRejection(request, message, detail, failure?.rejected)
      if (diagnosis instanceof RetryableSpeechError && diagnosis.rejected && diagnosis.voice && request.voice &&
        /unsupported|not supported|不支持/i.test(detail) && !/\bvalue\b|取值|必填|required/i.test(detail)) {
        const choice = await chooseRepair(detail, ['omitVoice', 'defaultVoice'])
        if (choice === 'omitVoice') throw new RetryableSpeechError(message, '', true)
      }
      throw diagnosis
    }
    await response.body?.cancel().catch(() => undefined)
    if ([408, 425, 429].includes(response.status) || response.status >= 500) throw new RetryableSpeechError(message)
    throw new Error(message)
  }
  if (arkAgentPlan) return await readArkAgentPlanAudio(response, request)
  if (!response.body) throw new Error('The speech provider returned an empty response.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_AUDIO_BYTES) throw new Error('The generated audio exceeds 24 MiB.')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const audio = Buffer.concat(chunks, size)
  if (size < 4 || !(audio.subarray(0, 3).toString() === 'ID3' || (audio[0] === 255 && (audio[1] & 0xe0) === 0xe0))) {
    throw new Error('The speech provider did not return an MP3 file.')
  }
  return audio
}

async function readArkAgentPlanAudio (response: Response, request: SpeechRequest): Promise<Buffer> {
  if (!response.body) throw new Error('Ark Agent Plan TTS returned an empty response.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const chunks: Buffer[] = []
  let pending = ''
  let totalBytes = 0
  let sawTerminal = false
  const consume = (text: string) => {
    pending += text
    const { objects, rest } = takeJsonObjects(pending)
    pending = rest
    for (const object of objects) {
      const result = JSON.parse(object) as { code?: number | string; message?: string; msg?: string; data?: string }
      const code = Number(result.code)
      if (code !== 0 && code !== 20_000_000) {
        const rawDetail = typeof result.message === 'string' ? result.message : typeof result.msg === 'string' ? result.msg : ''
        const detail = rawDetail.replaceAll(request.apiKey, '[redacted]').replaceAll(request.text, '[redacted]')
          .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240)
        const hint = code === 55_000_000 && !detail ? ': confirm TTS is enabled and the speaker ID exists, is active, and is authorized for seed-tts-2.0' : ''
        const message = `Ark Agent Plan TTS failed (code ${Number.isFinite(code) ? code : 'unknown'}${detail ? `: ${detail}` : hint}${speechLogId(response, request)}).`
        throw speechRejection(request, message, detail)
      }
      if (typeof result.data === 'string' && result.data) {
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(result.data)) throw new Error('Ark Agent Plan TTS returned invalid audio data.')
        const bytes = Buffer.from(result.data, 'base64')
        totalBytes += bytes.byteLength
        if (totalBytes > MAX_AUDIO_BYTES) throw new Error('The generated audio exceeds 24 MiB.')
        chunks.push(bytes)
      }
      if (code === 20_000_000) sawTerminal = true
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      consume(decoder.decode(value, { stream: !done }))
      if (done) break
    }
  } catch (error) {
    if (error instanceof Error && /Ark Agent Plan TTS|generated audio/.test(error.message)) throw error
    throw new Error('Ark Agent Plan TTS response could not be read.')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  if (pending.trim()) throw new Error('Ark Agent Plan TTS returned an incomplete audio response.')
  if (!sawTerminal || totalBytes < 4) throw new Error('Ark Agent Plan TTS completed without audio data.')
  const audio = Buffer.concat(chunks, totalBytes)
  if (!(audio.subarray(0, 3).toString() === 'ID3' || (audio[0] === 255 && (audio[1] & 0xe0) === 0xe0))) {
    throw new Error('Ark Agent Plan TTS did not return an MP3 file.')
  }
  return audio
}

function takeJsonObjects (text: string): { objects: string[]; rest: string } {
  const objects: string[] = []
  let start = -1
  let depth = 0
  let inString = false
  let escaped = false
  let consumed = 0
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (start < 0) {
      if (character === '{') {
        start = index
        depth = 1
        inString = false
        escaped = false
      }
      continue
    }
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === '{') depth += 1
    else if (character === '}' && --depth === 0) {
      objects.push(text.slice(start, index + 1))
      consumed = index + 1
      start = -1
    }
  }
  return { objects, rest: start < 0 ? text.slice(consumed) : text.slice(start) }
}

function audioAsset (id: string, title: string, generation?: CreativeCanvasAudioGeneration, folder?: string, autoRepair?: 'voice'): CreativeCanvasAudioAsset {
  return { id, title, src: `${CREATIVE_CANVAS_AUDIO_SCHEME}://asset/${id}`, ...(generation ? { generation } : {}), ...(folder ? { folder } : {}), ...(autoRepair ? { autoRepair } : {}) }
}

export function createStudioAudioService (folder: string, providers: () => SpeechProvider[], fetcher: typeof fetch = fetch) {
  const runningIds = new Set<string>()
  const jobs = new Map<string, CreativeCanvasAudioJob>()
  const repairs = new ConfirmedRepairs(folder)
  // A job's retry material dies with its queue entry. Never retain the resolved API key.
  const retries = new WeakMap<CreativeCanvasAudioJob, {
    input: CreativeCanvasAudioRequest; endpoint: string; adapter: AudioGenerationAdapter; voice?: string
  }>()
  const mp3 = (id: string) => path.join(folder, `${id}.mp3`)
  const info = (id: string) => path.join(folder, `${id}.json`)

  async function readAsset (id: string) {
    const metadata = await fs.readFile(info(id), 'utf8').then(value => JSON.parse(value) as Partial<CreativeCanvasAudioRequest & { autoRepair: 'voice' }> | null).catch(() => null)
    if (metadata) {
      const { title, providerId, model, text, voice, folder } = metadata
      if (typeof title === 'string' && typeof providerId === 'string' && providerId && typeof model === 'string' && model &&
          typeof text === 'string' && text.trim() && text.length <= STUDIO_SPEECH_TEXT_LIMIT &&
          typeof voice === 'string' && voice.length <= 128 && !/[\u0000-\u001f\u007f]/.test(voice)) {
        return audioAsset(id, title.slice(0, 160), { providerId, model, text, voice }, typeof folder === 'string' ? folder : undefined,
          metadata.autoRepair === 'voice' ? 'voice' : undefined)
      }
    }
    const title = await fs.readFile(path.join(folder, `${id}.title`), 'utf8').then(value => value.slice(0, 160), () => '')
    return audioAsset(id, title)
  }

  return {
    async retry (rawId: unknown, repair?: unknown) {
      const job = typeof rawId === 'string' && jobs.get(rawId)
      const saved = job && job.status === 'error' && retries.get(job)
      if (!saved) throw new Error('This speech job is not available for retry.')
      if (repair !== undefined && (repair !== 'voice' || saved.voice === undefined)) {
        throw new Error('This repair does not match the failed speech job.')
      }
      const input = repair === 'voice' ? { ...saved.input, voice: saved.voice } : saved.input
      return this.generate(input, saved)
    },
    async generate (raw: unknown, previous?: { endpoint: string; adapter: AudioGenerationAdapter }) {
      const request = validateSpeechRequest(raw, providers())
      if (previous && (previous.endpoint !== request.url.href || previous.adapter !== request.adapter)) {
        throw new Error('The speech provider URL or protocol changed. Review the new settings before submitting.')
      }
      const id = request.id
      if (runningIds.has(id)) throw new Error('Speech generation is already in progress.')
      if (runningIds.size >= MAX_RUNNING) throw new Error('Too many speech jobs. Wait for one to finish.')
      runningIds.add(id)
      const job: CreativeCanvasAudioJob = { id, title: request.title, status: 'running' }
      jobs.delete(id)
      jobs.set(id, job)
      if (jobs.size > MAX_RECENT_JOBS) {
        const oldest = [...jobs.values()].find(entry => entry.status !== 'running')
        if (oldest) jobs.delete(oldest.id)
      }
      const temporary = path.join(folder, `${id}.part`)
      try {
        await fs.mkdir(folder, { recursive: true, mode: 0o700 })
        if (await fs.stat(mp3(id)).then(stat => stat.isFile(), () => false)) {
          const asset = await readAsset(id)
          job.title = asset.title
          job.status = 'success'
          if (asset.autoRepair) job.autoRepair = asset.autoRepair
          return asset
        }
        const scope = [request.providerId, request.url.href, request.adapter, request.model, 'speech', request.apiKey]
        const original = request.voice
        const key = (voice: string) => repairFingerprint(scope, 'voice', original, voice)
        if (!previous) {
          for (const candidate of new Set([defaultStudioSpeechVoice(request.model, request.adapter), ''])) {
            if (candidate === original || !await repairs.has(key(candidate))) continue
            request.voice = candidate
            job.autoRepair = 'voice'
            break
          }
        }
        let audio: Buffer
        try {
          audio = await synthesizeSpeech(request, fetcher)
        } catch (error) {
          if (previous || !(error instanceof RetryableSpeechError) || !error.rejected) throw error
          if (job.autoRepair) {
            await repairs.set(key(request.voice), false)
            throw error
          }
          if (error.voice === undefined) throw error
          // Only a rejected validation request can be corrected. A 2xx
          // stream, network error or ambiguous result is never replayed.
          const current = validateSpeechRequest(request, providers())
          if (current.url.href !== request.url.href || current.adapter !== request.adapter || current.apiKey !== request.apiKey) throw error
          request.voice = error.voice
          job.autoRepair = 'voice'
          audio = await synthesizeSpeech(request, fetcher)
        }
        const { title, providerId, model, text, voice, folder: projectFolder } = request
        const generation = { providerId, model, text, voice }
        await fs.writeFile(temporary, audio, { mode: 0o600 })
        await fs.writeFile(info(id), JSON.stringify({ title, folder: projectFolder, ...generation, autoRepair: job.autoRepair }), { mode: 0o600 })
        await fs.rename(temporary, mp3(id))
        clearModelFailure(request)
        if (job.autoRepair) await repairs.set(key(voice), true)
        job.status = 'success'
        return audioAsset(id, title, generation, projectFolder, job.autoRepair)
      } catch (error) {
        job.status = 'error'
        job.providerId = request.providerId
        job.error = error instanceof Error ? error.message : 'Speech generation failed.'
        recordModelFailure(request, job.error)
        if (error instanceof RetryableSpeechError) {
          const { providerId, model, text, voice, title, folder, adapter, url } = request
          retries.set(job, { input: { id, providerId, model, text, voice, title, folder }, endpoint: url.href, adapter, voice: error.voice })
          job.canRetry = true
          if (error.voice !== undefined) job.repair = 'voice'
        }
        throw error
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => undefined)
        runningIds.delete(id)
      }
    },
    async list (): Promise<CreativeCanvasAudioLibrary> {
      const files = await fs.readdir(folder).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      const ids = files.filter(file => file.endsWith('.mp3')).map(file => file.slice(0, -4)).filter(id => ASSET_ID.test(id))
      const assets = await Promise.all(ids.map(readAsset))
      return { runningIds: [...runningIds], assets, jobs: [...jobs.values()].reverse().map(job => ({ ...job })) }
    },
    async serve (request: Request): Promise<Response> {
      const url = new URL(request.url)
      const id = url.pathname.slice(1)
      if (url.protocol !== `${CREATIVE_CANVAS_AUDIO_SCHEME}:` || url.hostname !== 'asset' || !ASSET_ID.test(id) || url.search || url.hash) {
        return new Response(null, { status: 404 })
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
      const file = mp3(id)
      const stat = await fs.lstat(file).catch(() => null)
      if (!stat?.isFile() || !stat.size) return new Response(null, { status: 404 })
      const headers = new Headers({ 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' })
      let start = 0
      let end = stat.size - 1
      const range = request.headers.get('range')
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range)
        if (match?.[1]) {
          start = Number(match[1])
          if (match[2]) end = Math.min(end, Number(match[2]))
        } else if (match?.[2]) start = Math.max(0, stat.size - Number(match[2]))
        if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start > end) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } })
        }
        headers.set('Content-Range', `bytes ${start}-${end}/${stat.size}`)
      }
      headers.set('Content-Length', String(end - start + 1))
      const stream = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file, { start, end }))
      return new Response(stream as ConstructorParameters<typeof Response>[0], { status: range ? 206 : 200, headers })
    }
  }
}

export async function registerCreativeCanvasAudio () {
  const { app, ipcMain, protocol } = await import('electron')
  const { mainState } = await import('./state.js')
  const service = createStudioAudioService(path.join(app.getPath('userData'), 'creative-canvas-audio'), () =>
    enabledGenerationProviders(mainState.settingsStore?.getProviders()))
  const generate = (request: unknown) => service.generate(request)
  mainState.generateCreativeCanvasAudio = generate
  ipcMain.handle(CREATIVE_CANVAS_AUDIO_CHANNELS.generate, (_event, request: unknown) => generate(request))
  ipcMain.handle(CREATIVE_CANVAS_AUDIO_CHANNELS.retry, (_event, id: unknown, repair: unknown) => service.retry(id, repair))
  ipcMain.handle(CREATIVE_CANVAS_AUDIO_CHANNELS.list, () => service.list())
  protocol.handle(CREATIVE_CANVAS_AUDIO_SCHEME, request => service.serve(request))
}
