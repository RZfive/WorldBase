<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

interface SelectionRegion {
  id: string
  artifactId: string
  nodeIds: string[]
  label: string
  color: string
  excerpt?: string
  createdAt: string
}

const props = defineProps<{
  htmlContent: string
  selections: SelectionRegion[]
}>()

const emit = defineEmits<{
  (e: 'surface', root: HTMLElement | null): void
}>()

const previewRoot = ref<HTMLElement | null>(null)

onMounted(() => emit('surface', previewRoot.value?.querySelector<HTMLElement>('[data-preview-kind]') ?? null))
onBeforeUnmount(() => emit('surface', null))

function sanitizeHtml (rawHtml: string): string {
  const parser = new DOMParser()
  const doc = parser.parseFromString(rawHtml, 'text/html')

  doc.querySelectorAll('script, iframe, object, embed, meta, link, base, form').forEach(node => {
    node.remove()
  })

  for (const element of Array.from(doc.body.querySelectorAll('*'))) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase()
      const value = attribute.value.trim()
      if (name.startsWith('on')) {
        element.removeAttribute(attribute.name)
        continue
      }

      if ((name === 'href' || name === 'src') && /^javascript:/i.test(value)) {
        element.removeAttribute(attribute.name)
      }
    }
  }

  return doc.body.innerHTML
}

const safeHtml = computed(() => sanitizeHtml(props.htmlContent))

const officeKind = computed(() => /data-preview-kind="(slides|workbook|word)"/.exec(props.htmlContent)?.[1])

function preventNavigation (event: MouseEvent) {
  const target = event.target as Element | null
  if (target?.closest('a')) {
    event.preventDefault()
  }
}
</script>

<template>
  <div
    ref="previewRoot"
    class="document-html-preview"
    :data-layout="officeKind"
    @click.capture="preventNavigation"
  >
    <div class="html-page-surface" :class="{ 'office-surface': officeKind }" v-html="safeHtml"></div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.document-html-preview {
  min-height: 240px;
  padding: 18px;
  overflow: auto;
  background:
    linear-gradient(180deg, rgba(15, 23, 42, 0.02), rgba(15, 23, 42, 0.06)),
    #d8dee9;
  @apply rounded-[var(--ui-radius-control)];
  user-select: text;
}

.html-page-surface {
  width: min(860px, 100%);
  margin: 0 auto;
  padding: 40px 48px;
  background: #fff;
  @apply text-[#111827];
  box-shadow: none;
  @apply rounded-[var(--ui-radius-sm)];
}

.document-html-preview[data-layout] {
  background: transparent;
  overflow: visible;
  padding: 0;
  border-radius: 0;
  min-height: 0;
}
.office-surface {
  width: 100%;
  padding: 0;
  border-radius: 0;
  background: transparent;
}
.document-html-preview[data-layout=word] {
  --page-gutter: clamp(12px, 3.6cqw, 36px);
  padding: 18px var(--page-gutter) 32px;
}
.document-html-preview[data-layout=word] :deep(.wb-docx) {
  zoom: var(--office-scale, 1);
  margin: auto;
  width: calc(var(--office-view-width, 100%) - var(--page-gutter) * 2);
}
.document-html-preview[data-layout=word] :deep(.wb-docx-page),
.document-html-preview[data-layout=slides] :deep(.wb-pptx-canvas) {
  border-radius: 1px;
  box-shadow: 0 0 0 1px #1d2c4512, 0 2px 5px #24364d0d, 0 8px 24px #273f600a;
}
.document-html-preview[data-layout=slides] :deep(.wb-pptx) {
  padding: 0;
  min-width: calc(var(--office-slide-width, 80%) + 24px);
}
.document-html-preview[data-layout=slides] :deep(.wb-pptx-slide) {
  margin: 0 auto;
  width: var(--office-slide-width, 95%);
  max-width: none;
  min-height: var(--office-stage-height, 0px);
  padding: 22px 0;
  display: grid;
  align-items: center;
  scroll-snap-align: start;
  scroll-snap-stop: always;
}
.document-html-preview[data-layout=slides] :deep(.wb-pptx-page) { display: none; }
.document-html-preview[data-layout=workbook], [data-layout=workbook] .office-surface {
  height: 100%;
  overflow: hidden;
  background: white;
}
.document-html-preview[data-layout=workbook] :deep(.wb-xlsx-table) { zoom: var(--office-scale, 1); }
:deep(.office-editing :is([data-office-cell], [data-office-paragraph])) { cursor: text; scroll-margin: 12px; }
:deep(.office-editing [data-office-paragraph]:hover) {
  background-color: color-mix(in srgb, var(--office-accent) 6%, transparent);
  outline: 1px solid color-mix(in srgb, var(--office-accent) 30%, transparent);
  outline-offset: 2px;
}
:deep(.office-changed) { box-shadow: inset 0 -2px #15a37e; }
:deep(.office-editing [data-office-paragraph].office-selected) {
  outline: 1.5px solid var(--office-accent);
  outline-offset: 2px;
  background-color: color-mix(in srgb, var(--office-accent) 6%, transparent);
}
:deep(.office-match) {
  outline: 2px solid #db930d;
  outline-offset: -1px;
  background-image: linear-gradient(#ffd35544, #ffd35544);
}

:deep(.office-editing .wb-pptx-p:empty) {
  min-height: 1em;
}
:deep(.html-page-surface:not(.office-surface) *) {
  max-width: 100%;
}

:deep(.html-page-surface:not(.office-surface) h1),
:deep(.html-page-surface:not(.office-surface) h2),
:deep(.html-page-surface:not(.office-surface) h3),
:deep(.html-page-surface:not(.office-surface) h4),
:deep(.html-page-surface:not(.office-surface) h5),
:deep(.html-page-surface:not(.office-surface) h6) {
  margin: 1.1em 0 0.45em;
  line-height: 1.25;
  @apply text-[#0f172a];
}

:deep(.html-page-surface:not(.office-surface) p),
:deep(.html-page-surface:not(.office-surface) li) {
  margin: 0.55em 0;
  line-height: 1.7;
}

:deep(.html-page-surface:not(.office-surface) table) {
  width: 100%;
  border-collapse: collapse;
  margin: 1em 0;
  @apply text-ui-body;
}

:deep(.html-page-surface:not(.office-surface) th),
:deep(.html-page-surface:not(.office-surface) td) {
  border: 1px solid #d1d5db;
  padding: 8px 10px;
  @apply text-left;
  vertical-align: top;
}

:deep(.html-page-surface:not(.office-surface) th) {
  background: #f3f4f6;
}

:deep(.html-page-surface:not(.office-surface) img) {
  display: block;
  margin: 0.8em auto;
}

:deep(.html-page-surface:not(.office-surface) a) {
  @apply text-[#1d4ed8];
  text-decoration: underline;
}

:deep(.html-page-surface:not(.office-surface) ::selection) {
  background: color-mix(in srgb, var(--app-accent) 34%, transparent);
}
</style>
