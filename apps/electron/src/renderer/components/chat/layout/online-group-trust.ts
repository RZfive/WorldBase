import type {
  LanDiscoveredPeer,
  LanPeerFreshness,
  OnlineGroupMember,
  OnlineGroupState,
  OnlineGroupTrustOutcome
} from '../../../../shared/online-group-types.js'

type Translate = (key: string, args?: Record<string, unknown>) => string

/** How a marker reads: a new device is only pointed out, a changed identity is a warning. */
export type TrustTone = 'neutral' | 'warning'

/** The words of the marker a device carries until the person says they know it; '' for one they know. */
export function freshnessLabel (freshness: LanPeerFreshness | undefined, t: Translate): string {
  if (!freshness) return ''
  return t(freshness === 'identityChanged' ? 'onlineGroups.freshnessIdentityChanged' : 'onlineGroups.freshnessNewDevice')
}

export function freshnessTone (freshness: LanPeerFreshness | undefined): TrustTone {
  return freshness === 'identityChanged' ? 'warning' : 'neutral'
}

/**
 * What to call the member who passed a request on to whoever can decide it: the
 * name the group lists for them, or their instance id when no row of the group
 * says it, as once they have left. That the request was passed on is said either
 * way, so a missing name never keeps it from being said. '' for a request that
 * came straight from the requester.
 *
 * Only a person's row counts: an Agent's row carries its owner's peer id too.
 */
export function forwarderLabel (
  forwardedBy: string | undefined,
  members: readonly Pick<OnlineGroupMember, 'kind' | 'peerId' | 'peerName'>[] | undefined
): string {
  if (!forwardedBy) return ''
  return members?.find(member => member.kind === 'human' && member.peerId === forwardedBy)?.peerName || forwardedBy
}

/** How the mark on a line reads. */
export interface TrustLine {
  /** The marker's words, how well the device is known; '' for a device the person knows. */
  marker: string
  /** “转述”, for a line with no room to say by whom: a badge after the marker; '' when nobody passed the request on. */
  relayed: string
  /** What the code is called; '' when there is no code. */
  label: string
  /** The code as it is compared, a group at a time; '' when there is none that reads. */
  code: string
  /** “由「…」转述”, how the line ends when a member passed the request on; '' when none did. */
  relayedBy: string
}

/**
 * How the mark reads: the badges first, then the code with its name, then who
 * passed the request on. On a line with room for no more than badges and a
 * code, “转述” is one of the badges and who it was is left to the hover.
 */
export function trustLine (
  read: { freshness?: LanPeerFreshness; safetyCode?: string; own?: boolean; relayedBy?: string },
  t: Translate
): TrustLine {
  return {
    marker: freshnessLabel(read.freshness, t),
    relayed: read.relayedBy ? t('onlineGroups.relayedBadge') : '',
    label: read.safetyCode ? t(read.own ? 'onlineGroups.localSafetyCodeLabel' : 'onlineGroups.safetyCodeLabel') : '',
    code: read.safetyCode || '',
    relayedBy: read.relayedBy ? t('onlineGroups.relayedBy', { name: read.relayedBy }) : ''
  }
}

/** The badges the line carries, in their order: the marker, then “转述”. */
export function trustBadges (line: TrustLine): string[] {
  return [line.marker, line.relayed].filter(Boolean)
}

/**
 * The line as it reads whole, for the hover of one that may be cut short:
 * “新设备 · 安全码 7F3A 91C2 05BD · 由「小明」转述”. It says who passed the
 * request on, and not the badge that says only that someone did.
 */
export function trustLineText (line: TrustLine): string {
  const code = [line.label, line.code].filter(Boolean).join(' ')
  return [line.marker, code, line.relayedBy].filter(Boolean).join(' · ')
}

/** The sentences a line may carry on hover, each by its key. */
export type TrustHint =
  | 'onlineGroups.safetyCodeHint'
  | 'onlineGroups.localSafetyCodeHint'
  | 'onlineGroups.inboxSafetyCodeHint'
  | 'onlineGroups.relayedSafetyCodeHint'

/**
 * Which sentence the line carries on hover. A code that a member passed on is
 * that member's word, which this device did not see on a connection of its own,
 * so the line says so whatever else it is: any other sentence would have the
 * person compare it as if it had been read here off the requester's own screen.
 */
export function trustHint (line: { own?: boolean; atDelivery?: boolean; relayed?: boolean }): TrustHint {
  if (line.relayed) return 'onlineGroups.relayedSafetyCodeHint'
  if (line.own) return 'onlineGroups.localSafetyCodeHint'
  if (line.atDelivery) return 'onlineGroups.inboxSafetyCodeHint'
  return 'onlineGroups.safetyCodeHint'
}

/** What “信任新身份” did, as the window is to tell of it. */
export interface TrustReport {
  /** `kept`, `replaced` or `replaced-elsewhere`. A state that does not say counts as `replaced`. */
  outcome: OnlineGroupTrustOutcome
  /** The whole of what to say. */
  message: string
  /**
   * Only for `replaced-elsewhere`: the message goes in the banner, where it stays until the
   * next action, instead of the notice that fades after a few seconds.
   */
  banner: boolean
  /** The safety code the message names, for the person to compare before trusting the device. */
  safetyCode?: string
}

/**
 * What to say of “信任新身份”, from the state that call returned and the card as it
 * was. Nothing was replaced on `kept`, and on `replaced-elsewhere` the new
 * certificate stood at some other address than the one recorded for the device,
 * so it cannot be told from an impostor's; the window must not sound as if
 * either were a clean success.
 */
export function describeTrustOutcome (
  state: Pick<OnlineGroupState, 'trustOutcome' | 'discovery'> | null | undefined,
  peer: Pick<LanDiscoveredPeer, 'instanceId' | 'displayName' | 'safetyCode'>,
  t: Translate
): TrustReport {
  const outcome = state?.trustOutcome ?? 'replaced'
  const name = peer.displayName
  if (outcome === 'kept') {
    return { outcome, message: t('onlineGroups.peerTrustKept', { name }), banner: false }
  }
  if (outcome === 'replaced') {
    return { outcome, message: t('onlineGroups.peerTrusted', { name }), banner: false }
  }
  // The code the device has now, as that call found it; failing that the one its card showed before.
  const safetyCode = state?.discovery.peers.find(item => item.instanceId === peer.instanceId)?.safetyCode || peer.safetyCode
  if (!safetyCode) {
    return { outcome, message: t('onlineGroups.peerTrustElsewhereNoCode', { name }), banner: true }
  }
  return {
    outcome,
    message: t('onlineGroups.peerTrustElsewhere', { name, code: safetyCode }),
    banner: true,
    safetyCode
  }
}

/** One reading of the state: whether it was a quiet one, and what discovery was failing before and after it. */
export interface StateRead {
  quiet: boolean
  failureBefore: string
  failureAfter: string
}

/**
 * What the error banner says once a reading of the state has replaced it.
 *
 * A quiet reading (the four-second poll, a change event) is not anything the
 * person did, so it leaves what an action put in the banner alone: the reason
 * an action failed would otherwise be gone before it was read. The one thing
 * that does follow the state is the explanation of a failing discovery, which
 * is the banner's way of saying why nothing is being found: it goes when
 * discovery works again, and changes when the reason does. The banner is known
 * to be holding that explanation by its saying exactly what discovery was
 * failing of before the reading.
 */
export function bannerAfterRead (banner: string, read: StateRead): string {
  if (!read.quiet) return ''
  if (read.failureBefore && banner === read.failureBefore) return read.failureAfter
  return banner
}
