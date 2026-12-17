import type { InjectionKey } from 'vue'
import type { FailedGeneration, RecoveryKind } from '../generation-recovery'
import type { StudioLanguageModelOption } from './image-studio-utils'

export const recoveryKey: InjectionKey<{
  lookup: (kind: RecoveryKind, id: string) => FailedGeneration | undefined
  pending: (kind: RecoveryKind, id: string) => boolean
  retry: (item: FailedGeneration, repair: boolean) => Promise<void>
  openSettings: (providerId?: string) => void
  languageModel: () => StudioLanguageModelOption | undefined
}> = Symbol('studio-recovery')
