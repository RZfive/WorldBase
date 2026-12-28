<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useEventListener } from '@vueuse/core'
import {
  DropdownMenuRoot, DropdownMenuTrigger, DropdownMenuContent,
  DropdownMenuPortal, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator
} from 'reka-ui'
import { ArrowUpRight, CircleUserRound, CreditCard, Globe, Settings, UserRound } from '@lucide/vue'
import UiButton from '../ui/button/Button.vue'
import { floatingStyles } from '../ui/styles'
import { useConnectAccount } from '../../utils/connect-account'
import { appUpdateState } from '../../utils/app-update-state'
import { connectPageUrl, showAccountModels } from '../../../shared/connect'

const props = defineProps<{ active: boolean, view: string, showLaunchpad: boolean }>()
const emit = defineEmits<{ openSettings: [category: string] }>()
const { t, locale } = useI18n()
const { binding, pending, failed, load } = useConnectAccount()
const { updateAvailable } = appUpdateState
const open = ref(false)
const websiteError = ref(false)
const shortcut = /Mac/i.test(navigator.platform) ? '⌘,' : 'Ctrl+,'
const name = computed(() => binding.value?.account.name.trim())
const initial = computed(() => Array.from(name.value || '')[0]?.toLocaleUpperCase())

watch(open, value => {
  if (value) {
    websiteError.value = false
    if (failed.value) void load()
  }
})
watch(() => [props.view, props.showLaunchpad], () => { open.value = false })

function navigate (page: string) {
  open.value = false
  emit('openSettings', page)
}
useEventListener(window, 'keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
    !(event.metaKey || event.ctrlKey) || event.key !== ',' ||
    document.querySelector('[aria-modal="true"], [role="alertdialog"]')) return
  event.preventDefault()
  navigate('general')
})
async function website () {
  try {
    const result = await window.electronAPI!.openExternalUrl(connectPageUrl('home', locale.value))
    if (!result.ok) throw new Error()
    open.value = false
  } catch { websiteError.value = true }
}
</script>

<template>
  <DropdownMenuRoot v-model:open="open" :modal="false">
    <DropdownMenuTrigger as-child>
      <UiButton variant="ghost" size="icon-lg" type="button" class="dock-account dock-item"
        :class="{ 'dock-active': active, 'has-account': binding, 'is-pending': pending }"
        :aria-label="t('connect.accountMenu')" :aria-description="updateAvailable ? t('appShell.updateAvailable') : undefined">
        <span class="account-avatar" aria-hidden="true">
          <template v-if="initial">{{ initial }}</template><UserRound v-else />
        </span>
        <span v-if="updateAvailable" class="dock-update-dot" aria-hidden="true" />
      </UiButton>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent side="right" align="end" :side-offset="8" :collision-padding="10"
        :aria-label="t('connect.accountMenu')" :class="[floatingStyles, 'dock-account-menu']">
        <DropdownMenuLabel class="account-summary">
          <span class="account-avatar" aria-hidden="true">
            <template v-if="initial">{{ initial }}</template><UserRound v-else />
          </span>
          <span class="summary-copy">
            <strong>{{ name || 'WorldBase' }}</strong>
            <small>{{ binding ? binding.device.name : t(pending ? 'connect.waiting' : 'connect.personalAccount') }}</small>
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator class="account-rule" />
        <DropdownMenuItem as-child @select="navigate('connect')">
          <UiButton variant="ghost" size="row" type="button" data-account-action="user">
            <CircleUserRound aria-hidden="true" />{{ t('connect.userSettings') }}
          </UiButton>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="showAccountModels" as-child @select="navigate('connect-models')">
          <UiButton variant="ghost" size="row" type="button" data-account-action="plan">
            <CreditCard aria-hidden="true" />{{ t('connect.models') }}
          </UiButton>
        </DropdownMenuItem>
        <DropdownMenuSeparator class="account-rule" />
        <DropdownMenuItem as-child @select="navigate('general')">
          <UiButton variant="ghost" size="row" type="button" data-account-action="settings">
            <Settings aria-hidden="true" />{{ t('appShell.settings') }}
            <kbd>{{ shortcut }}</kbd>
          </UiButton>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="updateAvailable" as-child @select="navigate('general-about')">
          <UiButton variant="ghost" size="row" type="button" data-account-action="update">
            <span class="update-indicator" />{{ t('appShell.updateAvailable') }}
          </UiButton>
        </DropdownMenuItem>
        <DropdownMenuItem as-child @select.prevent="website">
          <UiButton variant="ghost" size="row" type="button" data-account-action="website">
            <Globe aria-hidden="true" />{{ t('connect.website') }}<ArrowUpRight class="ml-auto" aria-hidden="true" />
          </UiButton>
        </DropdownMenuItem>
        <p v-if="websiteError" role="alert">{{ t('connect.error') }}</p>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<style scoped>
.dock-account.dock-item { -webkit-app-region:no-drag; position:relative; }
.dock-account[data-state=open] { background:var(--ui-field-hover); }
.account-avatar {
  position:relative; display:grid; place-items:center; flex:none;
  width:32px; height:32px; border-radius:50%; corner-shape:round;
  background:var(--app-accent-soft); color:var(--ui-accent-ink); font-size:14px; font-weight:600;
}
.is-pending .account-avatar { outline:1px solid var(--ui-accent-ink); outline-offset:2px; }
.has-account .account-avatar { background:var(--ui-primary); color:var(--app-on-accent); }
.dock-active::before { content:''; position:absolute; left:-4px; width:4px; height:24px; border-radius:4px; background:var(--ui-primary); }
.dock-update-dot, .update-indicator { width:8px; height:8px; background:var(--app-success); border-radius:50%; corner-shape:round; }
.dock-update-dot { position:absolute; right:2px; top:2px; box-shadow:0 0 0 2px var(--ui-surface); }
.update-indicator { margin-inline:4px; }
:global(.dock-account-menu) {
  z-index:700; width:min(250px, calc(100vw - 80px)); padding:6px;
  max-height:var(--reka-popper-available-height); overflow:auto; -webkit-app-region:no-drag;
}
.dock-account-menu [role=menuitem] {
  width:100%; gap:10px; border-radius:var(--ui-radius-sm); color:var(--ui-ink); min-height:36px;
}
.dock-account-menu [role=menuitem][data-highlighted] { background:var(--ui-field-hover); outline:none; }
.dock-account-menu svg, .summary-copy small, kbd { color:var(--ui-muted); }
.dock-account-menu .account-summary { display:flex; align-items:center; gap:10px; padding:10px; }
.summary-copy { display:grid; gap:2px; min-width:0; }
.summary-copy > * { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.summary-copy strong { font-weight:600; }
.summary-copy small, kbd { font-size:12px; line-height:17px; }
kbd { margin-left:auto; font-family:inherit; }
.account-rule { height:1px; background:var(--ui-stroke); margin:4px 8px; }
[role=alert] { padding:6px 12px; font-size:12px; color:var(--app-danger); }
</style>
