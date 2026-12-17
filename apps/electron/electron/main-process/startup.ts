/** Bound a startup wait without letting a late result advance the startup flow. */
export async function withStartupDeadline<T> (stage: string, timeoutMs: number, run: () => T | Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${stage} timed out after ${timeoutMs / 1000}s`)), timeoutMs)
      }),
      Promise.resolve().then(run).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${stage}: ${message}`, { cause: error })
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}
