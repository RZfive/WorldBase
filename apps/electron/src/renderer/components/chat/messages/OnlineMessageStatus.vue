<script setup lang="ts">
import { computed } from 'vue'
import type { OnlineMessageView } from '../types'
const props = defineProps<{ message: OnlineMessageView }>()
const read = computed(() => props.message.receipts.filter(r => r.status === 'read').length)
const delivered = computed(() => props.message.receipts.filter(r => r.status === 'read' || r.status === 'delivered').length)
</script>
<template>
  <details v-if="message.receipts.length || message.error" class="online-message-status">
    <summary :class="{ failed: message.error || message.receipts.some(r=>r.status==='failed') }">
      <span v-if="message.error">{{ $t('onlineGroups.sendFailed') }}</span>
      <span v-else-if="message.receipts.length && !delivered && message.receipts.every(r=>r.status==='pending')">{{ $t('onlineGroups.receipt_pending') }}</span>
      <span v-else-if="!message.receipts.length">{{ $t('onlineGroups.sent') }}</span>
      <span v-else>{{ $t('onlineGroups.receiptCounts', { delivered, read, total: message.receipts.length }) }}</span>
    </summary>
    <div class="receipt-list">
      <p v-if="message.error" role="alert">{{ message.error }}</p>
      <div v-for="receipt in message.receipts" :key="receipt.peerId" class="receipt-row">
        <span>{{ receipt.name }}</span><span :class="receipt.status" :title="receipt.error">{{ $t(`onlineGroups.receipt_${receipt.status}`) }}</span>
      </div>
    </div>
  </details>
  <span v-else class="online-message-status">{{ $t('onlineGroups.sent') }}</span>
</template>
<style scoped>
@reference '../../../../tailwind.css';
.online-message-status { @apply text-muted-foreground; align-self:center; font-size:11px; color:var(--ui-muted); max-width:100%; }
summary { cursor:pointer; padding:3px 0; list-style:none; }
summary::-webkit-details-marker {display:none;}
.failed,.receipt-row .failed { color:var(--app-danger); }
.receipt-list { min-width:220px; padding:10px 12px; margin-top:4px; border-radius:var(--ui-radius-panel); background:var(--ui-field); }
.receipt-list p { margin:0 0 6px; overflow-wrap:anywhere; }
.receipt-row { display:flex; gap:20px; justify-content:space-between; padding:4px 0; }
.receipt-row .read { color:var(--ui-primary); }
</style>
