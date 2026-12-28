import { randomUUID } from 'node:crypto'

// Only live, explicitly reviewable package requests can cross the task link.
// These IDs never enter the mobile snapshot. The LAN host replaces them with
// a grant-bound, single-use ticket. No pending request is persisted.
type Request = {
  title: string
  review: string
  decide: (approve: boolean) => boolean
  expires: number
}
const pending = new Map<string, Request>()

export function offerTeamReview (title: string, review: string, decide: Request['decide']) {
  if (!review.trim() || Buffer.byteLength(review) > 65536 ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(review)) return
  const id = randomUUID()
  pending.set(id, { title, review, decide, expires: Date.now() + 300000 })
  return () => { pending.delete(id) }
}

export function teamReviewRows (access: Record<string, unknown>) {
  // Older phones describe a single package. Do not offer them turn-wide consent.
  if (access.shareTeam !== true || access.teamTurnConsent !== true) return []
  return [...pending].flatMap(([id, request]) => request.expires > Date.now() ? [{
    id, kind: 'team' as const, title: request.title, status: 'waiting' as const,
    review: request.review, actions: ['deny', 'approve'] as const
  }] : [])
}

export function answerTeamReview (input: Record<string, unknown>) {
  if (input.kind !== 'team' || typeof input.id !== 'string' || input.text != null ||
    (input.action !== 'approve' && input.action !== 'deny')) return false
  const request = pending.get(input.id)
  if (!request || request.expires <= Date.now()) return false
  pending.delete(input.id)
  return request.decide(input.action === 'approve')
}

