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
@reference '../../../tailwind.css';

.dock-account.dock-item { @apply relative; -webkit-app-region: no-drag; }
.dock-account[data-state=open] { @apply bg-ui-field-hover; }
.account-avatar {
  @apply relative grid size-[32px] flex-none place-items-center rounded-full text-[14px] font-semibold text-ui-accent;
  corner-shape: round;
  background: var(--app-accent-soft);
}
.is-pending .account-avatar { outline:1px solid var(--ui-accent-ink); outline-offset:2px; }
.has-account .account-avatar { @apply bg-ui-primary; color: var(--app-on-accent); }
.dock-active::before { @apply absolute -left-[4px] h-[24px] w-[4px] rounded-[4px] bg-ui-primary; content: ''; }
.dock-update-dot, .update-indicator { @apply size-[8px] rounded-full; background: var(--app-success); corner-shape: round; }
.dock-update-dot { @apply absolute top-[2px] right-[2px]; box-shadow: 0 0 0 2px var(--ui-surface); }
.update-indicator { @apply mx-[4px]; }
:global(.dock-account-menu) {
  @apply z-[700] overflow-auto p-[6px];
  width: min(250px, calc(100vw - 80px));
  max-height: var(--reka-popper-available-height);
  -webkit-app-region: no-drag;
}
.dock-account-menu [role=menuitem] {
  @apply min-h-[36px] w-full gap-[10px] rounded-(--ui-radius-sm) text-ui-ink;
}
.dock-account-menu [role=menuitem][data-highlighted] { @apply bg-ui-field-hover outline-none; }
.dock-account-menu svg, .summary-copy small, kbd { @apply text-ui-muted; }
.dock-account-menu .account-summary { @apply flex items-center gap-[10px] p-[10px]; }
.summary-copy { @apply grid min-w-0 gap-[2px]; }
.summary-copy > * { @apply truncate; }
.summary-copy strong { @apply font-semibold; }
.summary-copy small, kbd { @apply text-[12px] leading-[17px]; }
kbd { @apply ml-auto; font-family: inherit; }
.account-rule { @apply mx-[8px] my-[4px] h-px bg-ui-stroke; }
[role=alert] { @apply px-[12px] py-[6px] text-[12px]; color: var(--app-danger); }
</style>
