<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { isBotWorkspaceId } from '../../../shared/bot-workspace'
import type { ConversationStorageDetails, ConversationStorageSize } from '../../../shared/storage-management'
import { sharedChatPanelState as chat } from '../chat/panel/shared-state'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle
} from '../ui/alert-dialog'
import UiButton from '../ui/button/Button.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'

type Chat = ConversationSummary & ConversationStorageSize
const props = defineProps<{
  conversations: Chat[]
  busy: boolean
  formatBytes: (size: number) => string
}>()
const emit = defineEmits<{ busy: [value: boolean], refresh: [] }>()
const { t, locale } = useI18n()
const pageSize = 8
const limit = ref(pageSize)
const query = ref('')
const byTokens = ref(false)
const expandedId = ref('')
const details = ref<ConversationStorageDetails | null>()
const confirming = ref(false)
const selectedId = ref('')
const selected = computed(() => props.conversations.find(item => item.id === selectedId.value))
const includeLogs = ref(false)
const deleting = ref(false)
const feedback = ref<{ key: 'deleted' | 'failed' | 'logsFailed', title: string }>()

function size (item: Chat) {
  return item.historyBytes + item.metadataBytes + item.logBytes
}
function tokenCount (item: Chat) {
  return (item.inputTokens ?? 0) + (item.outputTokens ?? 0)
}
function tokens (item: Chat) {
  if (item.inputTokens == null && item.outputTokens == null) return t('settings.storage.chat.missingTokens')
  return t('settings.storage.chat.tokens', {
    input: item.inputTokens?.toLocaleString(locale.value) ?? '—',
    output: item.outputTokens?.toLocaleString(locale.value) ?? '—'
  })
}
const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'short', timeStyle: 'short' }))
function updated (item: Chat) {
  const date = Date.parse(item.updatedAt || item.createdAt)
  return Number.isFinite(date) ? dateFormat.value.format(date) : '—'
}

const total = computed(() => props.conversations.reduce((sum, item) => sum + size(item), 0))
const matches = computed(() => {
  const term = query.value.trim().toLowerCase()
  const rows = term ? props.conversations.filter(item =>
    item.title?.toLowerCase().includes(term) || item.id.toLowerCase().includes(term)
  ) : props.conversations
  return byTokens.value ? [...rows].sort((a, b) => tokenCount(b) - tokenCount(a)) : rows
})
watch([query, byTokens], () => {
  limit.value = pageSize
  expandedId.value = ''
})

// Read one history only on demand. Discard results when another row opens or a scan replaces the list.
watch([expandedId, () => props.conversations], async ([id], _, onCleanup) => {
  details.value = undefined
  if (!id) return
  let stale = false
  onCleanup(() => { stale = true })
  try {
    const next = await window.electronAPI?.getStorageConversationDetails(id)
    if (!stale) details.value = next ?? null
  } catch {
    if (!stale) details.value = null
  }
})

function blocked (item: Chat) {
  if (item.groupId || item.channelBindingId || isBotWorkspaceId(item.id)) return t('settings.storage.chat.protected')
  if (chat.streamingConversationIds.has(item.id) || chat.activeStreamSessionIds.has(item.id)) return t('settings.storage.chat.running')
  return chat.deleteConversationFromStorage.value ? '' : t('settings.storage.chat.unavailable')
}

function askToDelete (item: Chat) {
  feedback.value = undefined
  selectedId.value = item.id
  includeLogs.value = false
  confirming.value = true
}

async function remove () {
  const item = selected.value
  if (!item || props.busy || deleting.value || blocked(item)) return
  const title = item.title || item.id
  const removeLogs = includeLogs.value && item.logBytes > 0
  deleting.value = true
  emit('busy', true)
  let deleted = false
  try {
    deleted = await chat.deleteConversationFromStorage.value?.(item.id) ?? false
    if (deleted && expandedId.value === item.id) expandedId.value = ''
    const logsFailed = deleted && removeLogs && !await window.electronAPI?.deleteAILogConversation(item.id, 'storage')
    feedback.value = { key: !deleted ? 'failed' : logsFailed ? 'logsFailed' : 'deleted', title }
  } catch {
    feedback.value = { key: deleted ? 'logsFailed' : 'failed', title }
  } finally {
    deleting.value = false
    emit('busy', false)
    emit('refresh')
  }
}
</script>

<template>
  <section class="storage-conversations">
    <header>
      <div>
        <h3>{{ t('settings.storage.chat.title') }}</h3>
        <p>{{ t('settings.storage.chat.summary', { count: conversations.length, size: formatBytes(total) }) }}</p>
      </div>
      <div class="chat-tools">
        <UiInput variant="search" as-child class="chat-search">
          <input v-model="query" type="search" class="storage-chat-search"
            :placeholder="t('settings.storage.chat.search')" :aria-label="t('settings.storage.chat.search')" />
          <template #trailing>
            <UiButton v-if="query" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="query = ''">
              <UiIcon name="x" />
            </UiButton>
          </template>
        </UiInput>
        <div class="sort-options">
          <UiButton size="sm" :variant="byTokens ? 'ghost' : 'card'" :aria-pressed="!byTokens" @click="byTokens = false">
            {{ t('settings.storage.chat.bySize') }}
          </UiButton>
          <UiButton size="sm" class="storage-chat-sort" :variant="byTokens ? 'card' : 'ghost'" :aria-pressed="byTokens" @click="byTokens = true">
            {{ t('settings.storage.chat.byTokens') }}
          </UiButton>
        </div>
      </div>
    </header>
    <p v-if="feedback" class="storage-chat-feedback" :class="{ warning: feedback.key !== 'deleted' }" role="status">
      {{ t('settings.storage.chat.' + feedback.key, { title: feedback.title }) }}
    </p>
    <div class="chat-list">
      <p v-if="!matches.length" class="empty">
        {{ t(query.trim() ? 'settings.storage.chat.noResults' : 'settings.storage.chat.empty') }}
      </p>
      <article v-for="item in matches.slice(0, limit)" :key="item.id" class="storage-chat" :data-chat-id="item.id">
        <div class="chat-row">
          <UiButton variant="ghost" size="row" class="storage-chat-toggle" :aria-expanded="expandedId === item.id"
            @click="expandedId = expandedId === item.id ? '' : item.id">
            <UiIcon name="chevron-right" :class="{ 'rotate-90': expandedId === item.id }" />
            <span class="chat-info">
              <strong :title="item.title || item.id">{{ item.title || item.id }}</strong>
              <span class="chat-meta">
                <time :datetime="item.updatedAt">{{ updated(item) }}</time>
                <span>{{ tokens(item) }}</span>
                <span v-if="blocked(item)">{{ blocked(item) }}</span>
              </span>
            </span>
            <span class="chat-size">{{ formatBytes(size(item)) }}</span>
          </UiButton>
          <UiButton class="storage-chat-delete" variant="ghost" size="sm"
            :disabled="busy || deleting || !!blocked(item)" :title="blocked(item) || undefined"
            @click="askToDelete(item)">
            <UiIcon name="trash" />{{ t('common.delete') }}
          </UiButton>
        </div>
        <div v-if="expandedId === item.id" class="storage-chat-details">
          <dl>
            <div><dt>{{ t('settings.storage.chat.history') }}</dt><dd>{{ formatBytes(item.historyBytes) }}</dd></div>
            <div><dt>{{ t('settings.storage.chat.metadata') }}</dt><dd>{{ formatBytes(item.metadataBytes) }}</dd></div>
            <div><dt>{{ t('settings.storage.chat.logs') }}</dt><dd>{{ formatBytes(item.logBytes) }}</dd></div>
          </dl>
          <p v-if="tokenCount(item)">{{ t('settings.storage.chat.totalTokens', {
            count: tokenCount(item).toLocaleString(locale)
          }) }}</p>
          <p v-if="details">{{ t('settings.storage.chat.details', {
            messages: details.messageCount, attachments: details.attachmentCount, size: formatBytes(details.attachmentBytes)
          }) }}</p>
          <p v-else>{{ t(details === null ? 'settings.storage.chat.detailsFailed' : 'common.loading') }}</p>
        </div>
      </article>
      <UiButton v-if="limit < matches.length" class="storage-chat-more" variant="ghost" @click="limit += pageSize">
        {{ t('settings.storage.chat.more') }}
      </UiButton>
    </div>

    <AlertDialog v-if="selected" v-model:open="confirming">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle class="break-words">{{ t('settings.storage.chat.confirm', { title: selected.title || selected.id }) }}</AlertDialogTitle>
          <AlertDialogDescription>
            {{ t('settings.storage.chat.warning', {
              size: formatBytes(selected.historyBytes + selected.metadataBytes + (includeLogs ? selected.logBytes : 0))
            }) }}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <label v-if="selected.logBytes" class="flex cursor-pointer items-center gap-2">
          <UiCheckbox as-child>
            <input class="storage-chat-logs" v-model="includeLogs" type="checkbox" />
          </UiCheckbox>
          {{ t('settings.storage.chat.includeLogs', { size: formatBytes(selected.logBytes) }) }}
        </label>
        <p v-if="blocked(selected)">{{ blocked(selected) }}</p>
        <AlertDialogFooter>
          <AlertDialogCancel class="storage-chat-cancel">{{ t('common.cancel') }}</AlertDialogCancel>
          <AlertDialogAction class="storage-chat-confirm" :disabled="busy || deleting || !!blocked(selected)" @click="remove">
            {{ t('common.delete') }}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.storage-conversations { @apply mt-6 text-left; container-type: inline-size; }
header, .chat-tools { @apply flex flex-wrap items-center justify-between gap-3; }
h3, p, dl, dd { margin: 0; }
h3 { @apply text-ui-section font-semibold; }
p, .chat-meta, dl { @apply text-ui-caption text-ui-muted; }
h3 + p { @apply mt-1; }
.chat-search { @apply w-52; }
.sort-options { @apply flex rounded-[var(--ui-radius-control)] bg-ui-field p-0.5; }
.sort-options [aria-pressed=true] { @apply text-ui-accent; }
.storage-chat-feedback { @apply mt-3 break-words; color: var(--app-success); }
.storage-chat-feedback.warning { color: var(--app-danger); }
.chat-list { @apply mt-3 overflow-hidden rounded-[var(--ui-radius-card)] bg-ui-surface; }
.empty { @apply p-5 text-center; }
.storage-chat + .storage-chat { border-top: 1px solid var(--ui-stroke); }
.chat-row { @apply flex items-center gap-2 px-3 py-1; }
.storage-chat-toggle { @apply min-w-0 flex-1 shrink; }
.chat-info { @apply grid min-w-0 flex-1 gap-0.5; }
.chat-info strong { @apply truncate font-medium text-ui-ink; }
.chat-meta { @apply flex flex-wrap gap-x-3; }
.chat-size { @apply whitespace-nowrap font-medium text-ui-ink; }
.storage-chat-delete:enabled { color: var(--app-danger); }
.storage-chat-details { @apply mx-6 mb-4 ml-12 grid gap-2; }
dl { @apply flex flex-wrap gap-x-6 gap-y-1; }
dl > div { @apply flex gap-2; }
dd { @apply whitespace-nowrap font-medium text-ui-ink; }
.storage-chat-more { @apply w-full; }

@container (max-width: 580px) {
  .chat-tools { @apply w-full gap-2; }
  .chat-search { @apply min-w-36 flex-1; }
  .chat-row { @apply gap-0 px-1; }
  .storage-chat-toggle { @apply grid grid-cols-[auto_1fr_auto] gap-y-0.5 px-2; }
  .chat-info { display: contents; }
  .chat-info strong { grid-column: 2; }
  .chat-meta { grid-area: 2 / 2 / 3 / 4; }
  .chat-size { grid-area: 1 / 3; }
  .storage-chat-delete { @apply px-2; }
  .storage-chat-delete :deep(svg) { display: none; }
  .storage-chat-details { @apply mx-3; }
}
</style>
