import type { InjectionKey } from 'vue'

export const messageBubbleContext: InjectionKey<{
  played: Set<string>
  lastStartedAt: number
}> = Symbol('message-bubble')
