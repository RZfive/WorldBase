<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { displayText } from '../../../../shared/tool-display-text.js'
import { webHint, webHost } from '../work-presentation'
import type { ChatMessageBlock, ToolRun } from '../types'
import ToolTraceMeta from './ToolTraceMeta.vue'
import ExecutionDisclosure from './ExecutionDisclosure.vue'

const props = defineProps<{
  sourceRun?: ToolRun
  block: Extract<ChatMessageBlock, { kind: 'web_fetch' }>
}>()
const expanded = defineModel<boolean>('expanded', { default: false })

const { locale } = useI18n()
const showContent = ref(false)
const url = computed(() => props.block.result.final_url || props.block.result.url)
const host = computed(() => webHost(url.value))
const snippets = computed(() => props.block.result.query_snippets?.slice(0, 3) || [])
const summary = computed(() => {
  const result = props.block.result
  const text = (result.description || result.content || '').replace(/\s+/g, ' ').trim()
  return text.length <= 320 ? text : text.slice(0, 320).trimEnd() + '…'
})
const fetchedAt = computed(() => {
  const time = Date.parse(props.block.result.fetched_at)
  return Number.isFinite(time) ? new Date(time).toLocaleString(locale.value) : ''
})
function toggleContent (event: Event) {
  showContent.value = (event.currentTarget as HTMLDetailsElement).open
}
</script>

<template>
  <ExecutionDisclosure
    v-model:expanded="expanded"
    :icon="props.block.result.ok ? 'globe' : 'alert'"
    :title="props.block.result.ok ? $t('chatUi.webReference') : $t('chatUi.webFetchFailed')"
    :meta="props.block.result.status ? `${props.block.result.status}` : ''"
    :detail="props.block.result.title || host"
    :hint="expanded ? undefined : webHint(block, $t)"
    :status="props.block.result.ok ? 'completed' : 'failed'"
  >
    <div class="web-fetch-topline">
      <span v-if="props.block.query" class="web-fetch-query">{{ props.block.query }}</span>
      <span>{{ host }}</span>
      <span v-if="props.block.result.content_type">{{ props.block.result.content_type }}</span>
      <span v-if="block.result.status">HTTP {{ block.result.status }} {{ block.result.status_text }}</span>
      <span v-if="block.result.query_match_count != null">{{ $t('chatUi.toolResult.matches', { count: block.result.query_match_count }) }}</span>
      <span v-if="fetchedAt">{{ $t('chatUi.toolTrace.fetchedAt', { time: fetchedAt }) }}</span>
      <span v-if="props.block.result.truncated">{{ $t('chatUi.contentTruncated') }}</span>
    </div>
    <a class="web-fetch-link" :href="url" data-chat-external="true">
      {{ props.block.result.title || host || $t('chatUi.webReference') }}
    </a>

    <div v-if="!props.block.result.ok" class="web-fetch-error">
      {{ displayText(props.block.result.error) || $t('chatUi.webFetchFailed') }}
    </div>

    <template v-else>
      <p v-if="summary" class="web-fetch-summary">{{ summary }}</p>

      <div v-if="snippets.length > 0" class="web-fetch-quotes">
        <blockquote v-for="snippet in snippets" :key="snippet" class="web-fetch-quote">{{ snippet }}</blockquote>
      </div>
      <details v-if="block.result.content && summary !== block.result.content.trim()" class="web-fetch-content" @toggle="toggleContent">
        <summary>{{ $t('chatUi.toolTrace.showContent') }}</summary>
        <pre v-if="showContent">{{ block.result.content }}</pre>
      </details>
    </template>
    <ToolTraceMeta v-if="sourceRun" class="web-identity" :run="sourceRun" />
  </ExecutionDisclosure>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.web-identity { margin-top: 9px; }

.web-fetch-topline {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  @apply text-muted-foreground text-ui-caption;
}

.web-fetch-query {
  @apply text-(--app-accent-strong);
  overflow-wrap: anywhere;
}

.web-fetch-link {
  display: inline-block;
  margin-top: 8px;
  @apply text-(--app-accent-strong);
  text-decoration: none;
  @apply text-ui-caption font-semibold;
  line-height: 1.45;
}

.web-fetch-link:hover {
  text-decoration: underline;
}

.web-fetch-summary,
.web-fetch-error {
  margin: 8px 0 0;
  @apply text-(--app-text-soft) text-ui-caption;
  line-height: 1.58;
}

.web-fetch-error { color: var(--app-danger); }
.web-fetch-content { margin-top: 8px; font-size: var(--text-ui-caption); }
.web-fetch-content summary { cursor: pointer; }
.web-fetch-content pre {
  font: inherit;
  max-height: min(40vh, 300px);
  white-space: pre-wrap;
  overflow: auto;
  color: var(--app-text-soft);
}

.web-fetch-quotes {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.web-fetch-quote {
  margin: 0;
  padding: 8px 10px;
  border-left: 2px solid var(--app-border-strong);
  background: transparent;
  @apply text-foreground text-ui-caption;
  line-height: 1.58;
}
</style>
