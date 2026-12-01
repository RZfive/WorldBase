import type { OnlineGroupJoinPolicy, OnlineGroupPublicSummary } from '../../../../shared/online-group-types.js'
import { normalizeOnlineGroupJoinPolicy } from '../../../../shared/online-group-join-policy'

/**
 * The ways a group takes new members, each with the catalog keys that name it
 * and explain what it means for the person wanting in.
 */
export const ONLINE_GROUP_JOIN_POLICY_OPTIONS: ReadonlyArray<{
  id: OnlineGroupJoinPolicy
  label: string
  hint: string
}> = [
  { id: 'open', label: 'onlineGroups.joinPolicyOpen', hint: 'onlineGroups.joinPolicyOpenHint' },
  { id: 'approval', label: 'onlineGroups.joinPolicyApproval', hint: 'onlineGroups.joinPolicyApprovalHint' },
  { id: 'invite-only', label: 'onlineGroups.joinPolicyInviteOnly', hint: 'onlineGroups.joinPolicyInviteOnlyHint' }
]

/** The option a stored policy stands for. A value from an older or newer peer still lands on one. */
export function onlineGroupJoinPolicyOption (policy: unknown) {
  const normalized = normalizeOnlineGroupJoinPolicy(policy)
  return ONLINE_GROUP_JOIN_POLICY_OPTIONS.find(option => option.id === normalized) || ONLINE_GROUP_JOIN_POLICY_OPTIONS[1]
}

export type OnlineGroupJoinAction = 'open' | 'request' | 'invite-only' | 'joined' | 'pending'

/**
 * What the control next to a discovered group does for this instance.
 * A peer on an older version reports `request`, which meant `approval`.
 */
export function onlineGroupJoinAction (
  group: Pick<OnlineGroupPublicSummary, 'id' | 'joinPolicy'>,
  memberGroupIds: Iterable<string> = [],
  pendingGroupIds: Iterable<string> = []
): OnlineGroupJoinAction {
  const policy = normalizeOnlineGroupJoinPolicy(group.joinPolicy)
  if ([...memberGroupIds].includes(group.id)) return 'joined'
  if (policy === 'invite-only') return 'invite-only'
  if ([...pendingGroupIds].includes(group.id)) return 'pending'
  return policy === 'open' ? 'open' : 'request'
}
