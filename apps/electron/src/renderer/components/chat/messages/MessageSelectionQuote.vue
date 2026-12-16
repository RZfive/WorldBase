<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import type { SentSelectionQuote } from '../panel/selection-quote-state'

defineProps<{ quote: SentSelectionQuote }>()
</script>

<template>
  <blockquote class="message-selection-quote" :aria-label="$t('chatUi.selectionQuoteFallback')">
    <details v-if="quote.text !== quote.preview">
      <summary>
        <span class="preview">{{ quote.preview }}</span>
        <span class="label">{{ $t('chatUi.selectionQuoteFallback') }}</span>
        <UiIcon class="caret" name="chevron-right" />
      </summary>
      <div class="selection">{{ quote.text }}</div>
    </details>
    <template v-else>{{ quote.text }}</template>
  </blockquote>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.message-selection-quote {
  @apply m-0;
  padding: .4em .75em;
  border-inline-start: 3px solid var(--ui-accent-ink);
  border-radius: 0 var(--ui-radius-xs) var(--ui-radius-xs) 0;
  background: color-mix(in srgb, var(--ui-canvas) 35%, transparent);
  color: color-mix(in srgb, var(--ui-ink) 75%, var(--ui-muted));
  font-size: .92em;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

summary {
  display: flex;
  align-items: center;
  gap: .5em;
  cursor: pointer;
  list-style: none;
}
summary:hover, summary:focus-visible { color: var(--ui-ink); }
.caret { margin-inline-start: auto; }
details[open] .caret { transform: rotate(90deg); }
details[open] .preview, details:not([open]) .label { display: none; }
.selection { margin-top: .25em; white-space: pre-wrap; }
</style>
