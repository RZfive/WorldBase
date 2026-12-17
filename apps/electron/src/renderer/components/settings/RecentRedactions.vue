<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RecentRedaction } from '../../../shared/privacy-redaction'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'

const { t, te, locale } = useI18n()
const COLLAPSED_ROWS = 4
const items = shallowRef<RecentRedaction[]>([])
const expanded = ref(false)
const visibleItems = computed(() => expanded.value ? items.value : items.value.slice(0, COLLAPSED_ROWS))
const busy = ref(false)
const error = ref('')
const pendingId = ref('')
const original = shallowRef<{ id: string; value: string } | null>(null)
const time = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'short', timeStyle: 'medium' }))
let revealVersion = 0

function fieldLabel (field: string) {
  const key = 'settings.general.privacy.fields.' + field
  return te(key) ? t(key) : field
}

function hideOriginal () {
  // Invalidate even a reply still in flight when the user hides or leaves the page.
  revealVersion++
  original.value = null
  pendingId.value = ''
}

async function toggleOriginal (id: string) {
  const api = window.electronAPI
  if (!api || busy.value) return
  const close = original.value?.id === id || pendingId.value === id
  hideOriginal()
  if (close) return
  const version = revealVersion
  pendingId.value = id
  error.value = ''
  try {
    const value = await api.revealPrivacyRedaction(id)
    if (version === revealVersion) original.value = { id, value }
  } catch {
    if (version === revealVersion) error.value = 'revealFailed'
  } finally {
    if (version === revealVersion) pendingId.value = ''
  }
}

async function updateList (clear = false) {
  const api = window.electronAPI
  if (!api || busy.value) return
  hideOriginal()
  busy.value = true
  error.value = ''
  try {
    if (clear) await api.clearPrivacyRedactions()
    items.value = clear ? [] : await api.listPrivacyRedactions()
    expanded.value = false
  } catch {
    if (!clear) items.value = []
    error.value = clear ? 'clearFailed' : 'listFailed'
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void updateList()
  window.addEventListener('blur', hideOriginal)
  document.addEventListener('visibilitychange', hideOriginal)
})
onBeforeUnmount(() => {
  hideOriginal()
  window.removeEventListener('blur', hideOriginal)
  document.removeEventListener('visibilitychange', hideOriginal)
})
</script>

<template>
  <section class="recent-redactions" :aria-busy="busy" @keydown.esc="hideOriginal">
    <header class="recent-header">
      <h3>{{ t('settings.general.privacy.recent') }}</h3>
      <div class="flex items-center">
        <UiButton variant="ghost" size="xs" :disabled="busy" @click="updateList()">
          <UiIcon name="refresh" />{{ t('settings.general.privacy.refresh') }}
        </UiButton>
        <UiButton variant="ghost" size="xs" :disabled="busy || !items.length" @click="updateList(true)">
          <UiIcon name="trash" />{{ t('common.clear') }}
        </UiButton>
      </div>
    </header>
    <p class="recent-note">{{ t('settings.general.privacy.retention') }}</p>
    <p v-if="error" role="alert">{{ t('settings.general.privacy.' + error) }}</p>
    <p v-else-if="!items.length" role="status">{{ t(busy ? 'common.loading' : 'settings.general.privacy.empty') }}</p>
    <ul v-if="items.length">
      <li v-for="item in visibleItems" :key="item.id">
        <div class="min-w-0">
          <div class="recent-data">
            <strong>{{ fieldLabel(item.field) }}</strong>
            <code v-if="original?.id === item.id" class="recent-original" dir="auto">{{ original.value }}</code>
            <code v-else>{{ item.preview }}</code>
            <span class="recent-replacement">
              <UiIcon name="arrow-right" aria-hidden="true" />
              <span class="sr-only">{{ t('settings.general.privacy.replacement') }}</span>
              <code>{{ item.replacement }}</code>
            </span>
          </div>
          <div class="recent-meta">
            {{ t('settings.general.privacy.sources.' + item.source) }} ·
            {{ t('settings.general.privacy.requests', { count: item.count }) }} ·
            <time :datetime="item.updatedAt">{{ time.format(new Date(item.updatedAt)) }}</time>
          </div>
        </div>
        <UiButton variant="secondary" size="xs" :disabled="busy" :aria-expanded="original?.id === item.id"
          @click="toggleOriginal(item.id)">
          {{ t(original?.id === item.id ? 'settings.general.privacy.hide' : pendingId === item.id ? 'common.cancel' : 'settings.general.privacy.reveal') }}
        </UiButton>
      </li>
    </ul>
    <UiButton v-if="items.length > COLLAPSED_ROWS" variant="ghost" size="xs"
      :aria-expanded="expanded" @click="hideOriginal(); expanded = !expanded">
      {{ t(expanded ? 'settings.general.privacy.collapse' : 'settings.general.privacy.showAll', { count: items.length }) }}
    </UiButton>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.recent-redactions {
  @apply min-w-0 rounded-[var(--ui-radius-panel)] bg-ui-surface px-4 py-3 text-ui-body;
  border: 1px solid var(--ui-stroke);
}

.recent-header,
li {
  @apply flex items-center justify-between gap-3;
}

.recent-header {
  @apply flex-wrap gap-y-1;
}

h3,
strong {
  @apply m-0 text-ui-body font-semibold;
}

p,
.recent-meta,
.recent-replacement {
  @apply m-0 text-ui-caption text-ui-muted;
}

p[role] {
  @apply mt-3;
}

p[role="alert"] {
  color: var(--app-warning);
}

ul {
  @apply m-0 mt-3 list-none p-0;
}

li {
  @apply py-2.5;
  border-top: 1px solid var(--ui-stroke);
}

.recent-data {
  @apply flex flex-wrap items-center gap-x-2 gap-y-1;
}

.recent-replacement {
  @apply inline-flex min-w-0 items-center gap-2;
}

.recent-replacement :deep(svg) {
  @apply size-3.5 shrink-0;
}

code {
  @apply min-w-0 text-ui-caption;
  overflow-wrap: anywhere;
}

.recent-original {
  @apply max-h-28 select-text overflow-auto whitespace-pre-wrap;
}

.recent-meta {
  @apply mt-1;
}
</style>
