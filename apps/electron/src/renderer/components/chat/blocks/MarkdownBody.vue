<script setup lang="ts">
import { onBeforeUnmount, ref, useId, watchPostEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { createMarkdownView, type MarkdownDiagram } from '../markdown'
import { preloadMermaid } from '../mermaid'
import { setCodeCopyState } from '../markdown-code-controls'
import { copyTextToClipboard } from '../export-utils'
import { stabilizeMarkdownImages } from '../media/image-stability'

const props = defineProps<{
  text: string
  mentionNames?: readonly string[]
  streaming?: boolean
  diagrams?: boolean
}>()
const emit = defineEmits<{ (e: 'diagrams', diagrams: MarkdownDiagram[]): void }>()
const { t } = useI18n()
const body = ref<HTMLElement>()
const update = createMarkdownView()
const footnotePrefix = useId() + '-'
let hasDiagrams = false
watchPostEffect(() => {
  if (!body.value) return
  const diagrams = update(body.value, props.text, {
    mentionNames: /[@＠]/.test(props.text) ? props.mentionNames : undefined,
    codeCopyLabel: t('chatUi.copy'),
    footnotePrefix,
    streaming: props.streaming,
    diagrams: props.diagrams,
    onFragment (root) {
      if (props.diagrams && props.streaming && root.querySelector('.md-diagram-pending')) preloadMermaid()
      if (root.getElementsByTagName('img').length) stabilizeMarkdownImages(root)
    }
  })
  if (diagrams.length || hasDiagrams) emit('diagrams', diagrams)
  hasDiagrams = diagrams.length > 0
})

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
  <div ref="body" class="markdown-body chat-markdown" @click="handleClick" @scroll.capture.passive="handleScroll" />
</template>
