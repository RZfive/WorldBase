import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { CliInstallStatus } from '../../../shared/cli-install'
import { usePageInteraction } from '../ui/page-interaction.js'

// Keep the operation alive if the user collapses the row during installation.
// Both the overview and the checkbox display the same verified result.
export function useCliInstall () {
  const interactive = usePageInteraction()
  const status = shallowRef<CliInstallStatus>()
  const progress = ref<'checking' | 'installing' | 'removing' | ''>('')
  const failure = ref<'checkFailed' | 'changeFailed' | ''>('')
  const external = computed(() => !status.value?.managed && Boolean(status.value?.installed || status.value?.conflict))
  const canToggle = computed(() => {
    const s = status.value
    return Boolean(interactive.value && !progress.value && s &&
      (s.managed || (s.available && !external.value && !s.error)))
  })
  const state = computed(() => {
    const s = status.value
    if (progress.value) return progress.value
    if (!s) return 'unavailable'
    if (external.value) return 'external'
    if (s.managed && s.conflict) return 'conflict'
    if (s.managed) return s.pathReady ? 'installed' : 'pending'
    return s.available ? 'absent' : 'unavailable'
  })
  const directory = computed(() => status.value?.path.replace(/[/\\][^/\\]+$/, ''))

  async function update (enabled?: boolean) {
    if (!interactive.value || progress.value) return
    if (enabled !== undefined && (!canToggle.value || enabled === status.value?.managed)) return
    progress.value = enabled === undefined ? 'checking' : enabled ? 'installing' : 'removing'
    failure.value = ''
    try {
      const api = window.electronAPI
      if (!api) throw new Error('CLI installer unavailable')
      status.value = enabled === undefined
        ? await api.getCliInstallStatus()
        : await api.setCliInstalled(enabled)
    } catch {
      // A lost acknowledgement cannot tell us which copy is now on disk.
      status.value = undefined
      failure.value = enabled === undefined ? 'checkFailed' : 'changeFailed'
    } finally {
      progress.value = ''
    }
  }

  function refresh () { void update() }
  onMounted(() => {
    refresh()
    window.addEventListener('focus', refresh)
  })
  onBeforeUnmount(() => window.removeEventListener('focus', refresh))
  watch(interactive, active => { if (active) refresh() })

  return { status, progress, failure, external, canToggle, state, directory, update, refresh }
}
