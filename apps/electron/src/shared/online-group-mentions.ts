import { normalizeMentionToken, resolveRoomAddress } from './group-mentions.js'
import type { OnlineGroupMember, OnlineGroupMessage } from './online-group-types.js'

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

/**
 * What an Agent is called in a group: the name its owner gave it when putting
 * it in, else the name it has on its owner's machine.
 */
export function onlineGroupAgentCalled (member: OnlineGroupMember): string {
  return member.agentName || member.role
}

/** How one Agent of a group is named. */
export interface OnlineGroupAgentNaming {
  member: OnlineGroupMember
  /** What it is called in the group. */
  name: string
  /** Whose it is. */
  owner: string
  /** Whether another Agent of the group goes by the same name. */
  shared: boolean
  /**
   * How to name it alone where its name is shared: the name, then its owner in
   * brackets (`Codex CLI（Li Lei）`). Empty where its name is its own alone, or
   * where its owner goes by no name.
   */
  alone: string
}

/**
 * How every Agent of a group is named, in the order the roster has them.
 *
 * A name given to an Agent when it is put in is refused if the group goes by
 * it already, so a shared name is left by windows that could not give one, and
 * by Agents that go by the name they have on their owner's machine. Two by one
 * name are both named by it, as the text cannot tell them apart; the name with
 * an owner in brackets after it names one of them.
 */
export function onlineGroupAgentNamings (members: ReadonlyArray<OnlineGroupMember>): OnlineGroupAgentNaming[] {
  const agents = members.filter(member => member.kind === 'agent')
  const byName = new Map<string, number>()
  for (const member of agents) {
    const token = normalizeMentionToken(onlineGroupAgentCalled(member))
    byName.set(token, (byName.get(token) || 0) + 1)
  }
  return agents.map(member => {
    const name = onlineGroupAgentCalled(member)
    const token = normalizeMentionToken(name)
    const owner = member.peerName.trim()
    const shared = Boolean(token) && (byName.get(token) || 0) > 1
    return { member, name, owner, shared, alone: shared && owner ? `${name}（${owner}）` : '' }
  })
}

/**
 * The member already going by `name`, compared the way an `@` compares names:
 * alike whatever the case, the spaces and the brackets. Undefined where the
 * name is free, and where it is nothing an `@` could ever match. The member
 * `exceptId` names is left out: an Agent put in again under a name it has
 * already.
 */
export function onlineGroupMemberCalled (
  members: ReadonlyArray<OnlineGroupMember>,
  name: string,
  exceptId = ''
): OnlineGroupMember | undefined {
  const token = normalizeMentionToken(name)
  if (!token) return undefined
  return members.find(member => (
    member.id !== exceptId
    && normalizeMentionToken(member.kind === 'agent' ? onlineGroupAgentCalled(member) : member.peerName) === token
  ))
}
