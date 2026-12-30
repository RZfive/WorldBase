<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import { Popover, PopoverAnchor, PopoverContent } from '../../ui/popover'
import UiButton from '../../ui/button/Button.vue'
import { useI18n } from 'vue-i18n'
import type { OnlineMessageView } from '../types'
const props = defineProps<{ message: OnlineMessageView }>()
const { t } = useI18n()
const open = ref(false)
let closeTimer: ReturnType<typeof setTimeout> | null = null

function showReceipts (): void {
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = null
  open.value = true
}

function hideReceipts (): void {
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = setTimeout(() => {
    open.value = false
    closeTimer = null
  }, 100)
}

onBeforeUnmount(() => {
  if (closeTimer) clearTimeout(closeTimer)
})

useEventListener(window, 'blur', () => {
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = null
  open.value = false
})

const read = computed(() => props.message.receipts.filter(r => r.status === 'read').length)
const delivered = computed(() => props.message.receipts.filter(r => r.status === 'read' || r.status === 'delivered').length)
const failed = computed(() => Boolean(props.message.error || props.message.receipts.some(r => r.status === 'failed')))
const pending = computed(() => props.message.receipts.length > 0 && props.message.receipts.every(r => r.status === 'pending'))
const allRead = computed(() => props.message.receipts.length > 0 && read.value === props.message.receipts.length)
const progress = computed(() => props.message.receipts.length ? read.value / props.message.receipts.length * 100 : 0)
const label = computed(() => {
  const counts = props.message.receipts.length
    ? t('onlineGroups.receiptCounts', { delivered: delivered.value, read: read.value, total: props.message.receipts.length })
    : t('onlineGroups.sent')
  if (failed.value) return `${t('onlineGroups.sendFailed')} · ${counts}`
  if (pending.value) return `${t('onlineGroups.receipt_pending')} · ${counts}`
  return counts
})
</script>
<template>
  <div v-if="message.receipts.length || message.error" class="online-message-status" :data-open="open" @mouseenter="showReceipts" @mouseleave="hideReceipts" @focusin="showReceipts" @focusout="hideReceipts">
    <Popover v-model:open="open">
    <PopoverAnchor as-child>
      <UiButton as-child variant="ghost" size="inline">
        <button type="button" class="receipt-trigger" :class="{ failed, pending, complete: allRead }" :title="label" :aria-label="label">
          <svg class="receipt-ring size-[18px]" viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
            <circle class="receipt-ring-track" cx="10" cy="10" r="7" stroke-width="1.6" />
            <circle v-if="progress > 0" class="receipt-ring-progress" cx="10" cy="10" r="7" stroke-width="1.8"
              pathLength="100" stroke-dasharray="100" :stroke-dashoffset="100 - progress" transform="rotate(-90 10 10)" />
            <path v-if="failed" d="M10 6.5v4M10 13.1v.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            <path v-else-if="allRead" d="m6.7 10 2.1 2.1 4.5-4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </UiButton>
    </PopoverAnchor>
    <PopoverContent class="receipt-list" side="top" align="end" :side-offset="4" :collision-padding="12" sticky="always" :aria-label="label" @mouseenter="showReceipts" @mouseleave="hideReceipts">
      <p v-if="message.error" role="alert">{{ message.error }}</p>
      <div v-for="receipt in message.receipts" :key="receipt.peerId" class="receipt-row">
        <span>{{ receipt.name }}</span><span :class="receipt.status" :title="receipt.error">{{ $t(`onlineGroups.receipt_${receipt.status}`) }}</span>
      </div>
    </PopoverContent>
    </Popover>
  </div>
  <span v-else class="online-message-status receipt-sent" :title="label" :aria-label="label">
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
      <circle cx="10" cy="10" r="7" stroke="currentColor" stroke-width="1.6" />
      <path d="m6.7 10 2.1 2.1 4.5-4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </span>
</template>
<style>
@reference '../../../../tailwind.css';
.online-message-status { position:relative; @apply text-muted-foreground; align-self:center; font-size:11px; color:var(--ui-muted); max-width:100%; }
.receipt-trigger,.receipt-sent { display:flex; align-items:center; justify-content:center; width:24px; height:24px; flex:0 0 24px; }
.receipt-trigger { cursor:pointer; padding:3px; border:0; background:transparent; color:inherit; border-radius:50%; corner-shape:round; }
.receipt-trigger:focus-visible { outline:2px solid var(--ui-focus); outline-offset:2px; }
.receipt-ring-track { stroke:var(--ui-muted); opacity:.3; }
.receipt-ring-progress { stroke:var(--ui-accent-ink); stroke-linecap:round; transition:stroke-dashoffset 220ms ease; }
.online-message-status .complete { color:var(--ui-accent-ink); }
.online-message-status .pending .receipt-ring-track { stroke-dasharray:3 2; opacity:.6; }
.online-message-status .failed .receipt-ring-track { stroke:currentColor; opacity:.5; }
@media (prefers-reduced-motion:reduce) { .receipt-ring-progress { transition:none; } }
.online-message-status .failed,.receipt-row .failed { color:var(--app-danger); }
.receipt-list[data-slot="popover-content"] { z-index:1300; box-sizing:border-box; width:220px; max-width:min(calc(100vw - 24px), var(--reka-popover-content-available-width)); max-height:min(calc(100vh - 24px), var(--reka-popover-content-available-height)); overflow:auto; padding:10px 12px; border:1px solid color-mix(in srgb, var(--ui-muted) 12%, transparent); border-radius:var(--ui-radius-panel); background:var(--ui-field); box-shadow:none; font-size:11px; color:var(--ui-muted); }
.receipt-row > span:first-child { min-width:0; overflow-wrap:anywhere; }
.receipt-row > span:last-child { flex-shrink:0; }
.receipt-list p { margin:0 0 6px; overflow-wrap:anywhere; }
.receipt-row { display:flex; gap:20px; justify-content:space-between; padding:4px 0; }
.receipt-row .read { color:var(--ui-accent-ink); }
</style>
