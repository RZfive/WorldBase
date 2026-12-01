import type { OnlineGroupJoinPolicy } from './online-group-types.js'

export const ONLINE_GROUP_JOIN_POLICIES: OnlineGroupJoinPolicy[] = ['open', 'approval', 'invite-only']

/**
 * Groups saved before the policy could be chosen carry `request`, which
 * meant the same as `approval`. Anything unrecognized reads as `approval`
 * too, so a newer peer's value never widens who may join on an older one.
 */
export function normalizeOnlineGroupJoinPolicy (value: unknown): OnlineGroupJoinPolicy {
  return value === 'open' || value === 'invite-only'
    ? value
    : 'approval'
}
