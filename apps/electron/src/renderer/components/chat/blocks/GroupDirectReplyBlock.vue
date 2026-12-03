<script setup lang="ts">
import { computed, inject, ref, type Ref } from 'vue'
import { renderMarkdown } from '../markdown'
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'group_direct_reply' }>
}>()

const chatMentionNames = inject<Readonly<Ref<string[]>>>('chatMentionNames', ref([]))
const reply = computed(() => props.block.directReply)
const contentHtml = computed(() => renderMarkdown(reply.value.content, { mentionNames: chatMentionNames.value }))
</script>

<template>
  <section class="direct-reply-card">
    <div class="direct-reply-header">
      <span class="direct-reply-badge">{{ $t('chatUi.groupDirectReplyLabel') }}</span>
      <span class="direct-reply-agent">{{ reply.agentName }}</span>
      <span v-if="!reply.endorsed" class="direct-reply-unsupported">{{ $t('chatUi.groupDirectReplyUnendorsed') }}</span>
    </div>
    <div class="markdown-body direct-reply-body" v-html="contentHtml" />
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.direct-reply-card {
  width: 100%;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 30%, var(--app-border));
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-accent) 6%, var(--app-panel));
  @apply text-foreground;
}
.direct-reply-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.direct-reply-badge {
  @apply text-ui-caption;
  font-weight: 800;
  letter-spacing: normal;
  @apply uppercase text-(--app-accent-strong);
}
.direct-reply-agent {
  @apply text-ui-caption font-bold text-(--app-text-strong);
}
.direct-reply-unsupported {
  @apply text-ui-caption text-muted-foreground;
  font-style: italic;
}
.direct-reply-body {
  @apply text-ui-caption;
  line-height: 1.6;
}
</style>
