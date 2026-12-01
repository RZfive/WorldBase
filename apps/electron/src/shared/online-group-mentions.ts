import { normalizeMentionToken, resolveRoomAddress } from './group-mentions.js'
import type { OnlineGroupMessage } from './online-group-types.js'

/** At most this many people one message is taken to name. */
export const ONLINE_GROUP_MENTION_MAX = 64

/**
 * Words that name every other person at once. "@所有人" is the one the
 * composer offers: it reaches people and nothing else. "@全员" and "@all"
 * also count here, on top of what they already did, which is hand the message
 * to every Agent; "@所有agent" is for Agents alone and names nobody.
 */
export const ONLINE_GROUP_EVERYONE_TOKENS: readonly string[] = [
  'all', 'everyone', '所有人', '大家', '全组', '全员', 'allpeople'
]

export interface MentionableHuman {
  peerId: string
  peerName: string
}

/**
 * The people a message @-names, by peer id. Whoever sends it is never among
 * them, however the text reads.
 */
export function resolveOnlineGroupMentions (
  content: string,
  humans: ReadonlyArray<MentionableHuman>,
  senderPeerId: string
): string[] {
  const others = humans.filter(human => human.peerId !== senderPeerId && human.peerName.trim())
  if (!others.length || !content.includes('@')) return []
  const address = resolveRoomAddress(
    content,
    others.map(human => ({ id: human.peerId, name: human.peerName })),
    '',
    ONLINE_GROUP_EVERYONE_TOKENS
  )
  if (!address.explicit) return []
  // Two people who go by the same name are both named by it: the text cannot
  // tell them apart, so leaving one out would be a guess.
  const resolved = new Set(address.agentIds)
  const resolvedNames = new Set(others
    .filter(human => resolved.has(human.peerId))
    .map(human => normalizeMentionToken(human.peerName)))
  return others
    .filter(human => (
      resolved.has(human.peerId)
      || resolvedNames.has(normalizeMentionToken(human.peerName))
    ))
    .map(human => human.peerId)
    .slice(0, ONLINE_GROUP_MENTION_MAX)
}

/**
 * Whether a message names this person. The list the sender worked out decides,
 * and the text is read as well: the text is what everyone sees, and a sender
 * on an older version sends no list at all. `humans` is the roster as this
 * copy of the group has it; left out, only this person's own name is looked for.
 */
export function onlineGroupMessageMentions (
  message: Pick<OnlineGroupMessage, 'kind' | 'senderPeerId' | 'content' | 'mentionPeerIds'>,
  self: MentionableHuman,
  humans: ReadonlyArray<MentionableHuman> = [self]
): boolean {
  if (message.kind === 'system' || message.senderPeerId === self.peerId) return false
  if (Array.isArray(message.mentionPeerIds) && message.mentionPeerIds.includes(self.peerId)) return true
  return resolveOnlineGroupMentions(message.content, humans, message.senderPeerId).includes(self.peerId)
}

/** What is kept of the list a message arriving from elsewhere claims: people in this group, nothing more. */
export function sanitizeOnlineGroupMentions (value: unknown, memberPeerIds: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) return []
  const kept: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !memberPeerIds.has(item) || kept.includes(item)) continue
    kept.push(item)
    if (kept.length >= ONLINE_GROUP_MENTION_MAX) break
  }
  return kept
}
