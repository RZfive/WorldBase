/** Ephemeral, main-window only. Never include this in task history or notifications. */
export interface ScheduledTaskPermission {
  cardId: string
  taskName: string
  toolName: string
  argsSummary: string
  expiresAt: number
  pendingCount: number
}
