/**
 * LAN-first collaboration model shared by the Electron main process,
 * preload bridge, and renderer.
 *
 * A group is replicated peer-to-peer: every member stores the same message
 * history and forwards new messages to the other online members. This keeps
 * the feature usable on a local network without a central WorldBase service.
 */

export type OnlineGroupAccessRole = 'owner' | 'admin' | 'member' | 'observer'

/**
 * How a new person gets in. `open` and `approval` groups are listed in
 * discovery with a join button; `invite-only` groups only grow by invitation.
 */
export type OnlineGroupJoinPolicy = 'open' | 'approval' | 'invite-only'

export type OnlineGroupMemberKind = 'human' | 'agent'

/** Longest role description a group keeps for an Agent. */
export const ONLINE_GROUP_AGENT_DESCRIPTION_MAX = 500

/** Longest name the owner of an Agent gives it in a group: what the others @-name it by. */
export const ONLINE_GROUP_AGENT_NAME_MAX = 80

/** Where a group Agent runs. Absent means a built-in WorldBase Agent. */
export type OnlineGroupAgentRuntime = 'local-cli'

export type OnlineGroupMessageKind = 'human' | 'agent' | 'system'

export type OnlineGroupBackground =
  | 'aurora'
  | 'ocean'
  | 'sunset'
  | 'forest'
  | 'graphite'
  | 'rose'

export type OnlineGroupDelegationStatus =
  | 'pending_owner_approval'
  | 'approved'
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'rejected'

export interface OnlineGroupIdentity {
  instanceId: string
  displayName: string
  role: string
  avatar?: string
  background?: OnlineGroupBackground
  tags?: string[]
  discoveryEnabled: boolean
  advertiseGroups: boolean
  createdAt: string
  updatedAt: string
}

export interface OnlineGroupPublicSummary {
  id: string
  name: string
  icon?: string
  memberCount: number
  ownerName: string
  joinPolicy: OnlineGroupJoinPolicy
}

/**
 * Whether this instance can talk to a discovered one. Instances only ever talk
 * over an encrypted channel, each showing a certificate that names it.
 *
 * - `secure`: the channel is open to it, and its certificate is the one known
 *   for its id.
 * - `outdated`: it is on a version without encryption, and announces neither a
 *   certificate nor an encrypted address. Nothing is sent to it.
 * - `untrusted`: its certificate is not the one known for its id. It is refused
 *   until the person says to trust the new one.
 * - `invalid`: what it announces does not make an identity, such as a
 *   certificate that does not read or that names another instance.
 */
export type LanPeerLink = 'secure' | 'outdated' | 'untrusted' | 'invalid'

/**
 * How well this instance knows a device. A marker for the person to judge by,
 * and nothing more: nothing is refused or held back for being new.
 *
 * - `newDevice`: first met within the last day, and not acknowledged since
 *   with “认识了”.
 * - `identityChanged`: its certificate was replaced by “信任新身份”, until it
 *   is acknowledged.
 */
export type LanPeerFreshness = 'newDevice' | 'identityChanged'

/** One instance discovery has seen, as `onlineGroups.state` lists it under `discovery.peers`. */
export interface LanDiscoveredPeer {
  instanceId: string
  displayName: string
  role: string
  avatar?: string
  background?: OnlineGroupBackground
  tags?: string[]
  baseUrl: string
  appVersion: string
  hostname: string
  capabilities: string[]
  /** The public certificate the instance announced, as PEM. */
  certificate?: string
  link: LanPeerLink
  /** Present for a `secure` peer this instance is still getting to know. Absent for one it knows. */
  freshness?: LanPeerFreshness
  /**
   * Safety code of the certificate the instance announced: twelve hex digits
   * in three groups, `7F3A 91C2 05BD`. The same digits are shown on that
   * machine as its own, so two people can compare them in person or over
   * some other channel. Present for `secure` and `untrusted` peers.
   */
  safetyCode?: string
  /** Read over the encrypted channel. Empty for a peer that is not `secure`. */
  groups: OnlineGroupPublicSummary[]
  /** Why the groups could not be read, when they could not. */
  profileError?: string
  address: string
  lastSeenAt: string
  online: boolean
}

/** Why discovery is failing, as reported by the harness. `channel-failed`: the encrypted channel could not be opened. */
export type LanDiscoveryErrorKind = 'send-failed' | 'receive-failed' | 'channel-failed'

export interface LanDiscoverySnapshot {
  running: boolean
  enabled: boolean
  local: {
    instanceId: string
    displayName: string
    role: string
    avatar?: string
    background?: OnlineGroupBackground
    tags?: string[]
    baseUrl: string
    appVersion: string
    hostname: string
    capabilities: string[]
    groups: OnlineGroupPublicSummary[]
    /** This machine's own safety code, once the channel has a certificate. */
    safetyCode?: string
  } | null
  peers: LanDiscoveredPeer[]
  multicastAddress: string
  port: number
  error?: string
  /** Category of `error`. Absent when the harness could not be asked at all. */
  errorKind?: LanDiscoveryErrorKind
}

export interface OnlineGroupAttachment {
  id: string
  name: string
  mimeType: string
  size: number
  sha256: string
  sourcePeerId: string
}

export interface OnlineGroupReceipt {
  peerId: string
  status: 'pending' | 'delivered' | 'read' | 'failed'
  updatedAt: string
  error?: string
}
export interface OnlineGroupSendOptions { messageId: string; replyTo?: string }

export interface OnlineGroupMessage {
  reactions?: {peerId: string; emoji: string; active: boolean; revision: number}[]
  receipts?: OnlineGroupReceipt[]
  replyTo?: string
  id: string
  groupId: string
  senderPeerId: string
  senderName: string
  senderRole: string
  senderAvatar?: string
  senderBackground?: OnlineGroupBackground
  senderTags?: string[]
  kind: OnlineGroupMessageKind
  content: string
  attachments: OnlineGroupAttachment[]
  createdAt: string
  delegationId?: string
  /**
   * The people the text @-names, by peer id, as the sender read it against the
   * roster: everyone else's copy keeps only the ids of people in the group.
   * Whoever sends it is never among them. Left out when it names nobody; a
   * sender on an older version never sends it, and the text is read instead.
   */
  mentionPeerIds?: string[]
}

export interface OnlineGroupAgentSettings {
  modelId?: string
  reasoningEffort?: string
  grantedPeerIds: string[]
}

export interface OnlineGroupMember {
  id: string
  peerId: string
  peerName: string
  kind: OnlineGroupMemberKind
  role: string
  avatar?: string
  background?: OnlineGroupBackground
  tags?: string[]
  accessRole: OnlineGroupAccessRole
  baseUrl: string
  agentId?: string
  /**
   * What the Agent is called in the group, and so what an `@` names it by:
   * the name its owner gave it when putting it in, else the name it has on
   * its owner's machine.
   */
  agentName?: string
  agentIcon?: string
  /** What the Agent is in this group. For a CLI platform: what its owner wrote when adding it. */
  agentDescription?: string
  agentRuntime?: OnlineGroupAgentRuntime
  joinedAt: string
  updatedAt: string
  /**
   * When the owner last changed this person's `accessRole`. It is compared
   * separately from `updatedAt`: people rewrite their own row whenever they
   * edit their name or avatar, and that must not undo a promotion they have
   * not heard about yet.
   */
  roleUpdatedAt?: string
}

export interface OnlineGroupDelegation {
  id: string
  groupId: string
  fromPeerId: string
  fromName: string
  fromAgentId?: string
  fromAgentName?: string
  toAgentMemberId: string
  toAgentName: string
  toOwnerPeerId: string
  task: string
  context?: string
  sourceMessageId?: string
  status: OnlineGroupDelegationStatus
  createdAt: string
  updatedAt: string
  decidedAt?: string
  result?: string
  error?: string
}

export interface OnlineGroup {
  /** Server-authoritative group; absent for LAN groups. */
  hosted?: boolean
  id: string
  name: string
  icon?: string
  description: string
  ownerPeerId: string
  ownerName: string
  /** This instance's own role; mirrors its human row in `members`. */
  accessRole: OnlineGroupAccessRole
  joinPolicy: OnlineGroupJoinPolicy
  createdAt: string
  updatedAt: string
  /** Last owner/admin edit of group name, icon, description or join policy. */
  settingsUpdatedAt?: string
  members: OnlineGroupMember[]
  messages: OnlineGroupMessage[]
  delegations: OnlineGroupDelegation[]
  /**
   * Response-only, after adding an Agent: the other members this change could
   * not reach yet. Not part of the stored group or a later state reading.
   */
  deliveryErrors?: string[]
}

export interface OnlineGroupInboxItem {
  id: string
  type: 'invitation' | 'join-request'
  direction: 'incoming' | 'outgoing'
  groupId: string
  groupName: string
  groupIcon?: string
  groupDescription?: string
  fromPeerId: string
  fromName: string
  fromRole: string
  fromAvatar?: string
  fromBackground?: OnlineGroupBackground
  fromTags?: string[]
  baseUrl: string
  role: string
  inviteToken?: string
  note?: string
  /**
   * Incoming join request: the requester joins the moment it is approved and
   * needs no invitation to accept. Absent for requesters on older versions,
   * which still receive an invitation.
   */
  directJoin?: boolean
  /**
   * Safety code of the sender's certificate as it was when this arrived. Kept
   * with the item, so that it can still be compared later.
   */
  fromSafetyCode?: string
  /**
   * How well this instance knew the sender when the list was read: `newDevice`
   * or `identityChanged`. Absent for a sender it knows, and for anything this
   * instance sent itself.
   */
  fromFreshness?: LanPeerFreshness
  /**
   * Incoming join request that a group member passed on to whoever can decide
   * it: the instance id of that member. Absent for a request that came straight
   * from the requester. With it, `fromSafetyCode` is the requester's own code as
   * that member relayed it, and not one this device saw on a connection of its
   * own.
   */
  forwardedBy?: string
  status: 'pending' | 'accepted' | 'declined' | 'approved' | 'rejected' | 'failed'
  createdAt: string
  updatedAt: string
  error?: string
}

/** Result of asking to join: the tracked request, plus the group when joining needed no approval. */
export type OnlineGroupJoinResult = OnlineGroupInboxItem & {
  group?: OnlineGroup
  /** Other members the admitting instance could not tell about this join yet. */
  deliveryErrors?: string[]
}

/**
 * What “信任新身份” did. The new certificate is taken from the device itself,
 * never from its announcement. The device is looked for where this instance's
 * own record says it last proved itself, then at the address its group member
 * rows carry, then where the announcement says.
 *
 * - `kept`: the device still answers with the recorded certificate. Nothing
 *   was swapped, and it stays untrusted while the announcement does.
 * - `replaced`: another certificate stood at the address this instance's
 *   record already had for the device, and is the one known from now on.
 * - `replaced-elsewhere`: one stood at some other address, the member rows' or
 *   the announcement's. Neither vouches for anything, so there is no way to
 *   tell the device from an impostor, and the safety code is to be compared
 *   before anything is trusted to it.
 */
export type OnlineGroupTrustOutcome = 'kept' | 'replaced' | 'replaced-elsewhere'

export interface OnlineGroupState {
  identity: OnlineGroupIdentity
  discovery: LanDiscoverySnapshot
  groups: OnlineGroup[]
  inbox: OnlineGroupInboxItem[]
  /** Groups in which someone @-named this person and they have not opened it since. */
  mentionGroupIds: string[]
  localAddresses: string[]
  serverPort: number
  /** Only on the state that `trustPeer` returns. */
  trustOutcome?: OnlineGroupTrustOutcome
  /**
   * Only on the state that approving a join returns: the other members the
   * admission could not reach yet.
   */
  deliveryErrors?: string[]
}

export interface OnlineGroupFileInput {
  name: string
  mimeType: string
  dataBase64: string
}

export interface OnlineGroupAttachmentData {
  name: string
  mimeType: string
  dataBase64: string
}

export interface OnlineGroupSendResult {
  messageId?: string
  group: OnlineGroup
  deliveryErrors: string[]
}

export interface OnlineGroupDelegationResult {
  group: OnlineGroup
  delegation: OnlineGroupDelegation
  executed: boolean
}

export interface OnlineGroupChangeEvent {
  action: string
  groupId?: string
}
