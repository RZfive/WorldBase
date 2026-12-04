/** Transport configuration only: groups and device identity remain in the Rust service. */
export interface RelayConfig {
  url: string
  token: string
  forceRelay: boolean
}
export interface RelayStatus {
  url: string
  configured: boolean
  connected: boolean
  forceRelay: boolean
  peerCount: number
  error: string | null
}

export interface ServerInvitePreview {
  groupId: string
  name: string
  description: string
  peerId: string
  server: string
  expiresAt: number
  remaining: number
}
