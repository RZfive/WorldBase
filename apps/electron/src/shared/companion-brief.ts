import { displayText } from './tool-display-text.js'

// Navigation identifiers stay local. Only bounded excerpts go into the brief.
export interface BriefContextRequest {
  companionId: string
  handoffs: { taskId: string; conversationId: string }[]
  reports: { id: string; reportId: string }[]
  bots: { id: string; reportId?: string }[]
}

export interface BriefConversation {
  id: string
  title: string
  updatedAt: string
  turns: { user: string; assistant: string }[]
}

export interface BriefContext {
  conversations: BriefConversation[]
  handoffs: { taskId: string; result: string }[]
  reports: { id: string; reportId: string; result: string }[]
  bots: { id: string; reportId?: string; title: string; time: string; result: string }[]
  incomplete: boolean
}

export function briefExcerpt (text: string, limit: number): string {
  if (typeof text !== 'string' || !Number.isSafeInteger(limit) || limit < 1) return ''
  // Scrub the entire text before cutting. A tail excerpt could otherwise
  // retain the value after its identifying "token=" was dropped.
  const clean = displayText(text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[redacted]'))
    .replace(/(?:密码|密钥|口令|验证码)\s*[:：=]\s*\S+/gu, '[redacted]')
    .replace(/data:[\w.+/-]+(?:;[^;,\s]+)*;base64,[a-z0-9+/=]+/gi, '[attachment]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/\s+/g, ' ').trim()
  if (clean.length <= limit) return clean
  const end = Math.floor(limit / 3)
  const head = clean.slice(0, limit - end - 1).replace(/[\uD800-\uDBFF]$/, '')
  return head + '…' + clean.slice(clean.length - end).replace(/^[\uDC00-\uDFFF]/, '')
}
