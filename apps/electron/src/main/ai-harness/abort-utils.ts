export const USER_ABORT_MESSAGE = 'AI generation stopped by user'
export const AI_REQUEST_CANCELLED_MESSAGE = 'AI request was cancelled'

export function normalizeAbortReason (reason: unknown, fallbackMessage = AI_REQUEST_CANCELLED_MESSAGE): Error {
  if (reason instanceof Error) {
    return reason
  }
  if (typeof reason === 'string' && reason.length > 0) {
    return new Error(reason)
  }
  return new Error(fallbackMessage)
}

/** Release the caller even if startup, transport or cleanup never settles.
 * The underlying operation still receives its own cancellation signal. */
export async function waitWithAbort<T> (signal: AbortSignal | undefined, start: () => T | Promise<T>): Promise<T> {
  if (!signal) return start()
  signal.throwIfAborted()
  let onAbort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(normalizeAbortReason(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const result = await Promise.race([start(), cancelled])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', onAbort!)
  }
}
