import type { LanDiscoverySnapshot } from '../../../../shared/online-group-types.js'

type Translate = (key: string, args?: Record<string, unknown>) => string

/** `navigator.platform` values of the platforms the desktop app ships for. */
export function isMacPlatform (platform: string): boolean {
  return /mac/i.test(platform)
}

/**
 * Explains a failing discovery in terms the user can act on; '' when discovery
 * is not failing.
 *
 * A failure the harness reports while it is running means the OS is not letting
 * WorldBase's packets through: on macOS that is the Local Network permission,
 * elsewhere a firewall. The raw OS text stays in `discovery.error`.
 */
export function describeDiscoveryFailure (
  discovery: Pick<LanDiscoverySnapshot, 'error' | 'errorKind'> | null | undefined,
  t: Translate,
  platform: string
): string {
  if (!discovery?.error) return ''
  const advice = t(isMacPlatform(platform)
    ? 'onlineGroups.localNetworkAdviceMac'
    : 'onlineGroups.localNetworkAdviceFirewall')
  if (discovery.errorKind === 'send-failed') {
    return t('onlineGroups.discoverySendFailed', { advice })
  }
  if (discovery.errorKind === 'receive-failed') {
    return t('onlineGroups.discoveryReceiveFailed', { advice })
  }
  return t('onlineGroups.discoveryFailed', { error: discovery.error })
}
