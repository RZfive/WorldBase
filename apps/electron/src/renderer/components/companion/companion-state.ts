import { shallowRef } from 'vue'
import type { DesktopActivity } from '../../../shared/desktop-notifications.js'

export const companionActivities = shallowRef<DesktopActivity[]>([])

export type CompanionThreadRequest = {
  text: string
  sourceId?: string
  stillOpen?: () => boolean
}
