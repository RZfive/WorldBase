import { automaticallyApproves, normalizeAuthMode, type AIExecutionAuthMode } from '../../shared/conversation-metadata.js'
import type { TeamSession } from './journal.js'
import type { TeamApproval } from './local.js'

type Receipt = 'granted' | 'denied' | 'autoGranted' | 'reviewGranted'
type Authorize = (request: TeamApproval, signal: AbortSignal) => Promise<boolean>

/** One human decision per root turn. A policy change can dismiss the card
 * without giving permission to reuse that decision on unrelated packages. */
export class TurnConsent {
  private readonly session: TeamSession
  private readonly authorize: Authorize
  private readonly waiters = new Set<(receipt: Receipt) => void>()
  private readonly dismissed = new AbortController()
  private closeCard?: () => boolean
  private mode: AIExecutionAuthMode
  private state: 'new' | 'asking' | 'granted' | 'denied' | 'policy' = 'new'
  mobile = false

  constructor (session: TeamSession, authorize: Authorize, mode?: AIExecutionAuthMode) {
    this.session = session
    this.authorize = authorize
    this.mode = automaticallyApproves(mode) ? 'auto' : normalizeAuthMode(mode)
  }

  get denied () { return this.state === 'denied' }

  setMode (mode: AIExecutionAuthMode) {
    this.mode = automaticallyApproves(mode) ? 'auto' : normalizeAuthMode(mode)
    if (this.mode === 'auto' && !this.session.closed && this.closeCard?.()) this.finish('autoGranted')
  }

  private finish (receipt: Receipt) {
    if (this.state !== 'asking') return
    this.state = receipt === 'granted' || receipt === 'denied' ? receipt : 'policy'
    this.closeCard = undefined
    for (const resolve of this.waiters) resolve(receipt)
  }

  private async ask (request: () => TeamApproval) {
    const expires = AbortSignal.any([this.session.signal, this.dismissed.signal, AbortSignal.timeout(300000)])
    const deny = () => this.finish('denied')
    expires.addEventListener('abort', deny, { once: true })
    try {
      const allowed = await this.authorize({
        ...request(),
        fromPhone: () => { this.mobile = true },
        onPolicyGrant: close => {
          this.closeCard = close
          return () => { this.closeCard = undefined }
        }
      }, expires)
      this.finish(allowed && !expires.aborted ? 'granted' : 'denied')
    } catch {
      deny()
    } finally {
      expires.removeEventListener('abort', deny)
    }
  }

  async check (taskId: string, signal: AbortSignal, reviewed: () => boolean, request: () => TeamApproval): Promise<Receipt> {
    if (signal.aborted || this.session.closed || this.denied) return 'denied'
    if (this.state === 'granted') return 'granted'
    // The bridge unregisters closeCard synchronously when the user responds.
    // Wait for its result before honoring a concurrent policy change.
    if (this.state !== 'asking' || this.closeCard) {
      if (this.mode === 'auto') return 'autoGranted'
      if (this.mode === 'review' && reviewed()) return 'reviewGranted'
    }
    if (this.state === 'policy') return 'denied'

    return await new Promise(resolve => {
      const finish = (receipt: Receipt) => {
        this.waiters.delete(finish)
        signal.removeEventListener('abort', cancel)
        unwatch()
        resolve(receipt)
      }
      const cancel = () => {
        finish('denied')
        // Stopping one child must not answer for its siblings.
        if (!this.waiters.size) this.dismissed.abort()
      }
      const unwatch = this.session.onReviewApproved(taskId, () => {
        if (this.mode !== 'review' || !this.closeCard || !reviewed()) return
        // A late model verdict covers just this text package. A sibling may
        // still need manual approval, including for a file or isolated draft.
        if (this.waiters.size > 1) finish('reviewGranted')
        else if (this.closeCard()) this.finish('reviewGranted')
      })
      signal.addEventListener('abort', cancel, { once: true })
      this.waiters.add(finish)
      if (this.state === 'new') {
        this.state = 'asking'
        void this.ask(request)
      }
    })
  }
}
