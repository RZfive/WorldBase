/** Stable host identity for tabs, approvals and CLI sessions across Bot runs. */
export function botWorkspaceId (goalId: string): `bot:${string}` {
  return `bot:${goalId}`
}

export function isBotWorkspaceId (value: unknown): value is `bot:${string}` {
  return typeof value === 'string' && value.startsWith('bot:') && value.length > 4
}
