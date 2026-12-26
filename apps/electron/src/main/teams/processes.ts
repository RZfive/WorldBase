/** A single lifetime for local workers and retained follow-ups. Renderer
 * navigation need not abort them, but quitting the app must reap both. */
export class TeamProcesses {
  private readonly quit = new AbortController()
  private readonly jobs = new Set<Promise<unknown>>()

  signal (task: AbortSignal): AbortSignal {
    return AbortSignal.any([this.quit.signal, task])
  }

  async track<T> (start: () => Promise<T>): Promise<T> {
    this.quit.signal.throwIfAborted()
    const job = start()
    this.jobs.add(job)
    try { return await job }
    finally { this.jobs.delete(job) }
  }

  async shutdown (): Promise<void> {
    this.quit.abort()
    if (!this.jobs.size) return
    // runLocalAgent escalates from TERM to KILL at 1.5 s. Give it time to
    // close pipes and release session locks without hanging app shutdown.
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled([...this.jobs]),
        new Promise(resolve => { timeout = setTimeout(resolve, 2500) })
      ])
    } finally { clearTimeout(timeout) }
  }
}
