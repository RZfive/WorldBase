import { generatedMediaKind, isGeneratedMediaId, type GeneratedMedia } from '../../shared/generated-media.js'
import { t } from '../i18n/main-i18n.js'

function record (value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// A provider error can contain its request, credentials, or an entire response
// body. Only retain a short diagnostic in the chat and tool log.
function diagnostic (value: unknown): string {
  const line = typeof value === 'string' ? value.trim().split(/[\r\n]/, 1)[0] : ''
  if (!line || /[{}]|:\/\/|\b(?:data:|bearer\s|sk-[\w-]+|(?:api[_ -]?key|token|authorization|prompt|text)\s*[:=])/i.test(line)) {
    return t('mainDialog.mediaReceiptMissing')
  }
  return line.slice(0, 300)
}

function imageResults (result: Record<string, unknown>, failed: boolean): GeneratedMedia[] {
  const media: GeneratedMedia[] = []
  if (!failed) {
    // Older single requests returned library entries directly.
    const images = result.images ?? result.entries
    if (Array.isArray(images)) {
      for (const image of images.slice(0, 80)) {
        const id = record(image).id
        if (isGeneratedMediaId(id)) media.push({ kind: 'image', status: 'success', id })
      }
    }
  }

  // Rust separates valid requests from rejected ones. Restore their input
  // order so the affected item in a partially accepted batch is identifiable.
  const tasks = !failed && Array.isArray(result.tasks) ? result.tasks : []
  const errors = Array.isArray(result.errors) ? result.errors : []
  const batch = [...tasks.slice(0, 20), ...errors.slice(0, 20)].map(record)
  batch.sort((a, b) => typeof a.index === 'number' && typeof b.index === 'number' ? a.index - b.index : 0)
  for (const task of batch.slice(0, 20)) {
    if (!task.error && isGeneratedMediaId(task._queueId)) {
      media.push({ kind: 'image', status: 'queued', id: task._queueId })
    } else {
      media.push({ kind: 'image', status: 'error', error: diagnostic(task.error) })
    }
  }
  const count = result.truncated
  if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) {
    media.push({ kind: 'image', status: 'error', error: t('mainDialog.imageBatchSkipped', { count }) })
  }
  return media
}

/** Only transport local IDs and status through IPC. The original payload may
 * include prompts, filenames, base64 data, or untrusted remote URLs. */
export function generatedMediaResult (name: string, content: unknown, isError: boolean) {
  const kind = generatedMediaKind(name)
  if (!kind) return
  let value = content
  if (typeof content === 'string') {
    try { value = JSON.parse(content) } catch { /* Tool execution errors can be plain text. */ }
  }
  const result = record(value)
  const failed = isError || result.ok === false || result.status === 'error' || Boolean(result.error)
  const media = kind === 'image' ? imageResults(result, failed) : []
  if (kind !== 'image' && result.kind === kind) {
    const id = kind === 'audio' ? result.assetId : result.jobId
    const status = result.status
    if (isGeneratedMediaId(id)) {
      if (failed) media.push({ kind, status: 'error', id, error: diagnostic(result.error) })
      else if (status === 'success' || (kind === 'video' && (status === 'queued' || status === 'running'))) {
        media.push({ kind, status, id })
      }
    }
  }
  if (!media.length) {
    const error = diagnostic(result.error ?? (isError && typeof value === 'string' ? value : undefined))
    media.push({ kind, status: 'error', error })
  }
  // Keep accepted tasks live even when a different item in the batch failed.
  return media.every(item => item.status === 'error') ? { media, error: media[0].error } : { media }
}
