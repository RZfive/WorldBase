import { createSharedComposable, useEventListener } from '@vueuse/core'
import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { connectOrigin, isConnectLoginUrl, type Binding, type Pending, type Region } from '../../shared/connect'

// The main window's dock outlives the two account panels. A browser handoff
// can finish after leaving Settings without persisting the login URL in
// localStorage or the renderer's navigation state.
export const useConnectAccount = createSharedComposable(() => {
  const binding = shallowRef<Binding>()
  const pending = shallowRef<Pending>()
  // A restored browser request retains its kind but never its launch URL.
  // Older native builds only signal a browser request with the URL.
  const browserLogin = computed(() => pending.value?.browserLogin === true || !!pending.value?.loginUrl)
  const ready = ref(false)
  const busy = ref(false)
  const failed = ref(false)
  const api = window.electronAPI
  let origin = ''
  let live = true
  let retry: ReturnType<typeof setTimeout> | undefined
  let lastCheck = 0
  let delay = 2500

  function canCheck () {
    return live && browserLogin.value && pending.value && pending.value.expiresAt * 1000 > Date.now()
  }
  function schedule () {
    clearTimeout(retry)
    if (canCheck()) retry = setTimeout(check, delay)
  }
  function check () {
    if (!canCheck() || busy.value) return
    if (Date.now() - lastCheck < 1500) { schedule(); return }
    lastCheck = Date.now()
    delay = Math.min(12000, delay + 2000)
    void submit('finish').catch(() => { if (delay >= 12000) failed.value = true })
  }

  function updateAccount (spaceId: string, account: Binding['account']) {
    const current = binding.value
    if (current?.spaceId === spaceId && current.account.id === account.id && current.account.name !== account.name) {
      binding.value = { ...current, account }
    }
  }

  async function load () {
    if (busy.value) return
    if (!api?.connect) { failed.value = true; return }
    busy.value = true
    try {
      const result = await api.connect({ op: 'accounts' })
      binding.value = result.accounts[0]
      pending.value = result.pending
      origin = result.origin
      failed.value = false
      ready.value = true
    } catch {
      failed.value = true
    } finally {
      busy.value = false
      schedule()
    }
  }

  async function openBrowser () {
    const url = pending.value?.loginUrl
    if (!url || !canCheck() || origin !== connectOrigin || !isConnectLoginUrl(url)) throw new Error()
    const result = await api!.openExternalUrl(url)
    if (!result.ok) throw new Error()
  }

  async function submit (op: 'login' | 'finish' | 'cancel',
    options?: { name: string, region: Region }) {
    if (!api?.connect || busy.value) return
    busy.value = true
    clearTimeout(retry)
    try {
      const result = await api.connect({ op, spaceId: pending.value?.spaceId, ...options })
      failed.value = false
      if ('pending' in result) {
        if (pending.value?.spaceId !== result.spaceId) { delay = 2500; lastCheck = 0 }
        pending.value = result
        if (op === 'login' && live && result.loginUrl) await openBrowser()
      } else {
        pending.value = undefined
        if ('account' in result) binding.value = result
      }
    } finally {
      busy.value = false
      schedule()
    }
  }

  useEventListener(window, 'focus', check)
  onScopeDispose(() => { live = false; clearTimeout(retry) })
  void load()
  return { binding, pending, browserLogin, ready, busy, failed, load, submit, openBrowser, updateAccount }
})
