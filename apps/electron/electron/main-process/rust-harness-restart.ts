/**
 * Brings the harness back when it goes away on its own.
 *
 * What the harness serves is served from its process, and goes with it: the
 * 19527 interface (project pages opened from a phone, the IM webhooks), the
 * online-group channel, discovery, and the projects it runs. Without this a
 * harness that crashes is started again only by the next RPC, and until
 * somebody touches the window nobody sends one: for that long no phone
 * reaches a project page and no other instance reaches this one.
 *
 * So a harness that had become ready and then went away without the host
 * stopping it is started again from here, after a pause. The first pause is
 * 2 seconds, since the process just gone needs a moment to let go of its
 * ports (19527, 19529 and the discovery socket) and a harness started at
 * once fails to take them. Each pause after a try is twice the one before, up
 * to 30 seconds: a harness that goes away as soon as it is up must not be
 * followed round at the pace of the first pause.
 *
 * Five tries are made in a row and no more. They take about a minute, and a
 * harness still not up after that is more likely kept down by its
 * surroundings (a data directory that will not open, a binary that is not
 * there) than by an accident worth waiting out. From there the harness is
 * left to what brought it back before: the next thing that needs it.
 *
 * The tries are counted again from zero once a harness has stayed up for a
 * minute. A crash now and then is not a run of them, and must not wait
 * longer each time.
 *
 * Nothing here knows the harness, Electron or the clock. Starting one,
 * whether the application is quitting, the timers and the log are brought in,
 * so a test runs the whole of it without waiting.
 */

export interface RustHarnessRestarterOptions {
  /**
   * Brings the harness up the way anything else does that needs it. It
   * resolves once a harness process has become ready, and rejects when one
   * could not be.
   */
  start: () => Promise<unknown>
  /**
   * True once the application has begun to quit. A harness that goes away
   * while the application quits is supposed to, and is not brought back on
   * the way out. It is asked when a harness goes away and again when the
   * timer fires, since quitting may have begun while the timer was waiting.
   */
  isQuitting: () => boolean
  /** `setTimeout` and `clearTimeout` as the application has them. */
  setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  /** A line each time a harness is about to be brought back, and one when the tries are given up. */
  warn: (message: string) => void
}

export interface RustHarnessRestarter {
  /**
   * A harness process that had become ready went away without the host
   * stopping it. `processGeneration` is which one: the count of harness
   * processes that had become ready when it did. Nothing is brought back at
   * once from here.
   */
  exited (error: Error, processGeneration: number): void
  /**
   * A harness process has become ready, whichever way it was started. One
   * that a waiting try was for needs no try any more, and from here the
   * minute is counted that a harness has to stay up for the tries to start
   * over.
   */
  ready (): void
  /** Nothing is brought back from here on and nothing is waited for: the application is quitting. */
  stop (): void
}

// The first pause is not shorter: the process that just went away needs a
// moment to let go of its ports, and a harness started at once fails to
// take them.
const FIRST_DELAY_MS = 2_000
// A harness that goes away as soon as it is up must not be followed round
// at the pace of the first pause.
const MAX_DELAY_MS = 30_000
// Five pauses come to about a minute. A harness still not up after that is
// more likely kept down by its surroundings than by an accident worth
// waiting out, and the application must not keep trying for ever.
const MAX_TRIES = 5
// How long a harness has to stay up for a crash to be an accident and not
// one of a run of them.
const SETTLED_MS = 60_000

/**
 * How long to wait before try `attempt` of a run of tries: 2, 4, 8 and 16
 * seconds, and 30 from the fifth on.
 */
export function restartDelayMs (attempt: number): number {
  return Math.min(FIRST_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS)
}

function reason (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createRustHarnessRestarter (options: RustHarnessRestarterOptions): RustHarnessRestarter {
  // The tries made in a row without a harness staying up for a minute after
  // one of them.
  let tries = 0
  // The timer waiting to make the next try.
  let waiting: ReturnType<typeof setTimeout> | null = null
  // The timer counting the minute a harness has to stay up.
  let settling: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const dropWaiting = (): void => {
    if (waiting === null) return
    options.clearTimer(waiting)
    waiting = null
  }

  const dropSettling = (): void => {
    if (settling === null) return
    options.clearTimer(settling)
    settling = null
  }

  const givenUp = (what: string): string =>
    `[main] ${what}; no more tries: ${MAX_TRIES} have been made without the harness staying up for a minute. It will be started by the next thing that needs it.`

  /** Waits, then makes try `attempt`. The try counts whether or not it brings a harness up. */
  const tryAfter = (attempt: number): void => {
    waiting = options.setTimer(async () => {
      waiting = null
      // Asked again here, and not only when the harness went away: quitting
      // may have begun while the timer was waiting.
      if (options.isQuitting()) return
      tries = attempt
      try {
        await options.start()
      } catch (error) {
        // Nothing is up, so there is no minute to count: this try has
        // failed. Only the last of them is said, since the line that
        // promised a try has been written already and a line per try would
        // say it over and over.
        if (stopped) return
        if (tries >= MAX_TRIES) {
          options.warn(givenUp(`The Rust harness could not be started on try ${MAX_TRIES} (${reason(error)})`))
          return
        }
        tryAfter(tries + 1)
      }
    }, restartDelayMs(attempt))
  }

  return {
    exited (error, processGeneration) {
      // The harness that was up is gone: the minute it had to stay up was
      // not had.
      dropSettling()
      // One that goes away while the application quits is supposed to.
      if (stopped || options.isQuitting()) return
      const wentAway = `The Rust harness went away on its own (process ${processGeneration}: ${reason(error)})`
      if (tries >= MAX_TRIES) {
        // A harness brought up by something else after the tries were given
        // up, gone inside the minute: the surroundings are as they were.
        options.warn(givenUp(wentAway))
        return
      }
      const attempt = tries + 1
      options.warn(`[main] ${wentAway}; bringing it back in ${restartDelayMs(attempt) / 1000} seconds (try ${attempt} of ${MAX_TRIES}).`)
      tryAfter(attempt)
    },

    ready () {
      if (stopped) return
      // Up, whichever way it was started, so a try that was waiting is not
      // needed.
      dropWaiting()
      dropSettling()
      // Nothing to count down from when no try has been made: a harness that
      // starts as it should sets no timer at all.
      if (tries === 0) return
      settling = options.setTimer(() => {
        settling = null
        tries = 0
      }, SETTLED_MS)
    },

    stop () {
      stopped = true
      dropWaiting()
      dropSettling()
    }
  }
}
