<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, useId, watchPostEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { createMarkdownView, type MarkdownDiagram, type MarkdownHtmlPreview } from '../markdown'
import { preloadMermaid } from '../mermaid'
import { decorateFileMentions } from './file-mentions'
import { botFileMentions } from '../panel/bot-file-links'
import { setCodeCopyState } from '../markdown-code-controls'
import { copyTextToClipboard } from '../export-utils'
import { stabilizeMarkdownImages } from '../media/image-stability'
import HtmlPreviewCard from '../media/HtmlPreviewCard.vue'
import ImageGallery from '../media/ImageGallery.vue'
import type { ImageSelection, MarkdownImageGroup } from '../media/image-gallery'

defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  text: string
  mentionNames?: readonly string[]
  streaming?: boolean
  diagrams?: boolean
  groupImages?: boolean
  interactiveHtml?: boolean
  botFileLinks?: boolean
}>(), { interactiveHtml: true })
const emit = defineEmits<{
  (e: 'diagrams', diagrams: MarkdownDiagram[]): void
  (e: 'openImageGroup', selection: ImageSelection): void
}>()
const { t } = useI18n()
const body = ref<HTMLElement>()
const update = createMarkdownView()
const footnotePrefix = useId() + '-'
const htmlPreviews = shallowRef<MarkdownHtmlPreview[]>([])
const imageGroups = shallowRef<MarkdownImageGroup[]>([])
let renderedPreviews: MarkdownHtmlPreview[] = []
let hasDiagrams = false

function sameHtmlPreviews (next: MarkdownHtmlPreview[]): boolean {
  return next.length === renderedPreviews.length && next.every(
    (preview, index) => preview.target === renderedPreviews[index]?.target && preview.code === renderedPreviews[index]?.code
  )
}

watchPostEffect(() => {
  if (!body.value) return
  const result = update(body.value, props.text, {
    mentionNames: /[@＠]/.test(props.text) ? props.mentionNames : undefined,
    codeCopyLabel: t('chatUi.copy'),
    footnotePrefix,
    streaming: props.streaming,
    diagrams: props.diagrams,
    groupImages: props.groupImages,
    htmlPreviews: props.interactiveHtml !== false,
    onFragment (root) {
      if (props.botFileLinks) decorateFileMentions(root, botFileMentions)
      if (props.diagrams && props.streaming && root.querySelector('.md-diagram-pending')) preloadMermaid()
      if (root.getElementsByTagName('img').length) stabilizeMarkdownImages(root)
    }
  })
  if (result.imageGroups.length || imageGroups.value.length) imageGroups.value = result.imageGroups
  if (!sameHtmlPreviews(result.htmlPreviews)) {
    renderedPreviews = result.htmlPreviews
    htmlPreviews.value = result.htmlPreviews
  }
  if (result.diagrams.length || hasDiagrams) emit('diagrams', result.diagrams)
  hasDiagrams = result.diagrams.length > 0
})

const resetTimers = new Set<ReturnType<typeof setTimeout>>()
const scrollTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
function activateFileLink (event: KeyboardEvent): void {
  if (!(event.target instanceof HTMLAnchorElement) || !event.target.hasAttribute('data-file-path')) return
  event.preventDefault()
  event.target.click()
}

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
  <div ref="body" class="markdown-body chat-markdown" v-bind="$attrs" @click="handleClick" @keydown.enter="activateFileLink" @scroll.capture.passive="handleScroll" />
  <Teleport v-for="(group, index) in imageGroups" :key="index" :to="group.target">
    <ImageGallery :images="group.images" @open="emit('openImageGroup', $event)" />
  </Teleport>
  <!-- The parser supplies the actual position, even inside a list or quote.
       Vue keeps the same interactive preview instance as the answer grows. -->
  <Teleport v-for="(preview, index) in htmlPreviews" :key="index" :to="preview.target">
    <HtmlPreviewCard :code="preview.code" />
  </Teleport>
</template>
