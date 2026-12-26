/** One per-run grant to a verified desktop-channel peer. */
export interface TaskSharing {
  peerId: string
  name: string
  safetyCode: string
  control: boolean
  shareRooms: boolean
  shareTeam?: boolean
  remainingSeconds: number
}

export type ManageTaskSharing = (request:
  | { op: 'status' | 'revoke' }
  | { op: 'grant', peerId: string, safetyCode: string }
) => Promise<TaskSharing | null>
