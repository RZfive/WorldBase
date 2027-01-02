import { useLocalStorage } from '@vueuse/core'
import { computed, ref, shallowRef } from 'vue'
import type { ComputerUsePermissionStatus, ComputerUsePermissionTarget } from '../../shared/computer-use-permissions'

export type { ComputerUsePermissionStatus }
type PermissionAPI = Pick<NonNullable<Window['electronAPI']>,
  'getComputerUsePermissions' | 'refreshComputerUsePermissions' | 'requestComputerUsePermissions'>

export const computerUseEnabled = useLocalStorage('worldbase.chat.computerUse', false, {
  writeDefaults: false,
  flush: 'sync'
})

/** Only explicit setup and opted-in turns recheck macOS. */
export function createComputerUsePermissionState (
  getAPI: () => PermissionAPI | undefined = () => window.electronAPI
) {
  const status = shallowRef<ComputerUsePermissionStatus | null>(null)
  const granted = computed(() => status.value?.granted ?? null)
  const grantedCount = computed(() => Number(status.value?.screen === 'granted') + Number(!!status.value?.accessibility))
  const checking = ref(false)
  const requesting = ref(false)
  let initialization: Promise<void> | null = null
  let refreshing: Promise<ComputerUsePermissionStatus | null> | null = null
  let requestingPromise: Promise<boolean> | null = null

  async function initialize (): Promise<ComputerUsePermissionStatus | null> {
    initialization ??= Promise.resolve().then(async () => {
      status.value = await getAPI()?.getComputerUsePermissions() ?? null
    }).catch(() => {})
    await initialization
    return status.value
  }

  function refresh (): Promise<ComputerUsePermissionStatus | null> {
    if (refreshing) return refreshing
    checking.value = true
    // Serialize with the initial IPC read so a late snapshot cannot undo a recheck.
    refreshing = initialize().then(async () => {
      status.value = await getAPI()?.refreshComputerUsePermissions() ?? null
      return status.value
    }).catch(() => {
      status.value = null
      return null
    }).finally(() => {
      checking.value = false
      refreshing = null
    })
    return refreshing
  }

  /** Success means Settings opened. Only a separate status check can confirm a grant. */
  function request (target: ComputerUsePermissionTarget): Promise<boolean> {
    if (requestingPromise) return requestingPromise
    requesting.value = true
    requestingPromise = Promise.resolve().then(async () => {
      const api = getAPI()
      if (!api) return false
      await api.requestComputerUsePermissions(target)
      return true
    }).catch(() => false).finally(() => {
      requesting.value = false
      requestingPromise = null
    })
    return requestingPromise
  }

  return { status, granted, grantedCount, requesting, checking, initialize, refresh, request }
}

export const computerUsePermissions = createComputerUsePermissionState()
