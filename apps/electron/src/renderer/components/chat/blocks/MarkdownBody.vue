<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { renderMarkdown } from '../markdown'
import { setCodeCopyState } from '../markdown-code-controls'
import { copyTextToClipboard } from '../export-utils'
import { vStableImages } from '../media/image-stability'

const props = defineProps<{ text: string; mentionNames?: readonly string[] }>()
const { t } = useI18n()
const html = computed(() => renderMarkdown(props.text, {
  mentionNames: props.mentionNames,
  codeCopyLabel: t('chatUi.copy')
}))
const resetTimers = new Set<ReturnType<typeof setTimeout>>()
const scrollTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
function handleScroll(event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLElement) || !target.matches('pre, .markdown-table-scroll')) return
  const previous = scrollTimers.get(target)
  if (previous) clearTimeout(previous)
  if (target.dataset.scrolling !== 'true') target.dataset.scrolling = 'true'
  scrollTimers.set(target, setTimeout(() => {
    delete target.dataset.scrolling
    scrollTimers.delete(target)
  }, 900))
}
async function handleClick(event: MouseEvent): Promise<void> {
  const target = event.target
  if (!(target instanceof Element)) return
  const button = target.closest<HTMLButtonElement>('.markdown-code-copy')
  if (!button || !(event.currentTarget as Element)?.contains(button)) return
  const code = button.closest('.markdown-code-block')?.querySelector('pre code')?.textContent
  if (code == null) return
  button.disabled = true
  try {
    await copyTextToClipboard(code)
    setCodeCopyState(button, t('chatUi.copied'), true)
    const timer = setTimeout(() => {
      resetTimers.delete(timer)
      if (button.isConnected) setCodeCopyState(button, t('chatUi.copy'))
    }, 1600)
    resetTimers.add(timer)
  } catch (error) {
    button.title = error instanceof Error ? error.message : String(error)
  } finally { button.disabled = false }
}
onBeforeUnmount(() => {
  for (const timer of resetTimers) clearTimeout(timer)
  for (const timer of scrollTimers.values()) clearTimeout(timer)
})
</script>

<template>
  <div class="markdown-body chat-markdown" v-html="html" v-stable-images @click="handleClick" @scroll.capture.passive="handleScroll" />
</template>
