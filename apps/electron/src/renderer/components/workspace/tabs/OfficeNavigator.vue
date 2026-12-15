<script setup lang="ts">
import { computed, ref, shallowReactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { GalleryVerticalEnd, ListTree, X } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'

const props = defineProps<{
  surface: HTMLElement
  viewport: HTMLElement
  selectedIndex: number
}>()

const emit = defineEmits<{
  (event: 'navigate', index: number): void
  (event: 'close'): void
}>()

const { t } = useI18n()
const list = ref<HTMLElement>()
const isDeck = computed(() => props.surface.dataset.previewKind === 'slides')
const title = computed(() => t(isDeck.value ? 'chatUi.officeNavSlides' : 'chatUi.officeNavOutline'))
const selector = computed(() => isDeck.value ? '[data-office-slide]' : 'h1,h2,h3,h4,h5,h6')

function caption (section: HTMLElement) {
  const node = isDeck.value ? section.querySelector('[data-office-paragraph]') : section
  return node?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 160) ?? ''
}

const entries = computed(() => Array.from(props.surface.querySelectorAll<HTMLElement>(selector.value), section =>
  shallowReactive({
    section,
    label: caption(section),
    depth: isDeck.value ? 0 : Number(section.tagName[1]) - 1,
    canvas: isDeck.value ? section.querySelector<HTMLElement>('.wb-pptx-canvas') : null
  })
))

function label (index: number) {
  const entry = entries.value[index]
  if (!isDeck.value) return entry.label || `H${entry.depth + 1}`
  return [t('chatUi.officeSlide', { n: index + 1 }), entry.label].filter(Boolean).join(' · ')
}

// The source is the sanitized, script-free preview. Keep layout and artwork,
// but leave all source IDs, interaction and edit state on the main canvas.
function paint (frame: HTMLElement, canvas: HTMLElement | null) {
  if (!canvas) return
  const thumbnail = canvas.cloneNode(true) as HTMLElement
  thumbnail.querySelectorAll('script,style,iframe,object,embed,form,input,button,link,base,meta').forEach(el => el.remove())
  for (const el of [thumbnail, ...thumbnail.querySelectorAll('*')]) {
    for (const name of el.getAttributeNames()) {
      if (/^(?:on|data-office-)|^(?:id|tabindex|contenteditable|autofocus|draggable|href|xlink:href)$/i.test(name)) {
        el.removeAttribute(name)
      }
    }
    el.classList.remove('office-selected', 'office-changed', 'office-match')
  }
  frame.replaceChildren(thumbnail)
}

// Allocate only the previews within one or two slides of the visible strip.
// Editing text in place also refreshes the visible preview or outline label.
watch([list, entries], ([root, items], _, cleanup) => {
  if (!root) return
  const frames = root.querySelectorAll<HTMLElement>('.slide-frame')
  const indices = new Map(items.map((entry, index) => [entry.section, index]))
  const visibility = isDeck.value && new IntersectionObserver(records => {
    for (const record of records) {
      const frame = record.target as HTMLElement
      if (record.isIntersecting) paint(frame, items[Number(frame.dataset.index)].canvas)
      else frame.replaceChildren()
    }
  }, { root, rootMargin: '160px 0px' })
  if (visibility) frames.forEach(frame => visibility.observe(frame))

  const changes = new MutationObserver(records => {
    const dirty = new Set<number>()
    for (const { target } of records) {
      const parent = target instanceof Element ? target : target.parentElement
      const section = parent?.closest<HTMLElement>(selector.value)
      const index = section && indices.get(section)
      if (index != null) dirty.add(index)
    }
    for (const index of dirty) {
      items[index].label = caption(items[index].section)
      if (frames[index]?.firstChild) paint(frames[index], items[index].canvas)
    }
  })
  changes.observe(props.surface, { childList: true, characterData: true, subtree: true })
  cleanup(() => {
    if (visibility) visibility.disconnect()
    frames.forEach(frame => frame.replaceChildren())
    changes.disconnect()
  })
}, { flush: 'post' })

// Scroll only the navigation strip, never the workspace or its document.
function follow (index: number) {
  const root = list.value
  const row = root?.children[index] as HTMLElement | undefined
  if (!root || !row) return
  const top = row.offsetTop - 6
  const bottom = row.offsetTop + row.offsetHeight + 6
  if (top < root.scrollTop) root.scrollTop = top
  else if (bottom > root.scrollTop + root.clientHeight) root.scrollTop = bottom - root.clientHeight
}

watch([list, entries, () => props.selectedIndex], () => follow(props.selectedIndex), { flush: 'post' })

function move (event: KeyboardEvent, index: number) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return
  let next = index
  if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = entries.value.length - 1
  else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next--
  else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next++
  else return
  event.preventDefault()
  event.stopPropagation()
  const row = list.value?.children[next]
  if (!(row instanceof HTMLElement)) return
  row.focus({ preventScroll: true })
  follow(next)
  emit('navigate', next)
}
</script>

<template>
  <nav class="office-navigator" :class="{ slides: isDeck }" :aria-label="title" @keydown.esc.stop.prevent="emit('close')">
    <header class="nav-header">
      <GalleryVerticalEnd v-if="isDeck" aria-hidden="true" />
      <ListTree v-else aria-hidden="true" />
      <span>{{ title }}</span>
      <span class="nav-count">{{ entries.length }}</span>
      <UiButton
        variant="ghost" size="icon-xs" type="button" class="ml-auto"
        :aria-label="t('chatUi.officeNavClose')" :title="t('chatUi.officeNavClose')"
        @mousedown.prevent @click="emit('close')"
      ><X /></UiButton>
    </header>
    <div ref="list" class="nav-list">
      <UiButton
        v-for="(item, index) in entries" :key="index"
        size="row" variant="ghost" type="button" class="nav-item"
        :aria-label="label(index)" :title="label(index)" :aria-controls="viewport.id || undefined"
        :aria-current="index === selectedIndex ? (isDeck ? 'page' : 'location') : undefined"
        :tabindex="index === Math.max(0, selectedIndex) ? 0 : -1"
        @keydown="move($event, index)" @mousedown.prevent @click="emit('navigate', index)"
      >
        <span class="nav-number" aria-hidden="true">{{ index + 1 }}</span>
        <span
          v-if="isDeck" class="slide-frame" aria-hidden="true" inert
          :style="{ aspectRatio: item.canvas?.style.aspectRatio || '16/9' }" :data-index="index"
        ></span>
        <span
          v-else class="heading-label" :class="{ chapter: item.depth === 0 }"
          :style="{ marginInlineStart: Math.min(4, item.depth) * 8 + 'px' }"
        >{{ label(index) }}</span>
      </UiButton>
    </div>
    <p v-if="!isDeck && !entries.length" class="nav-empty">{{ t('chatUi.officeNavEmpty') }}</p>
  </nav>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.office-navigator {
  @apply flex min-h-0 flex-col select-none text-ui-caption;
  --nav-accent: #86b7ff;
  --nav-line: #76aaff;
  width: clamp(156px, 21%, 186px);
  flex: none;
  box-sizing: border-box;
  background: color-mix(in srgb, var(--app-panel) 74%, var(--app-panel-subtle));
  border-inline-end: 1px solid var(--app-border);
  color: var(--app-text);
}
.office-navigator.slides { --nav-accent: #ffb08b; --nav-line: #ff9268; }
:root[data-theme='light'] .office-navigator { --nav-accent: #205fc0; --nav-line: #377eed; }
:root[data-theme='light'] .office-navigator.slides { --nav-accent: #b74720; --nav-line: #e76b3c; }

.nav-header {
  @apply flex shrink-0 items-center gap-1.5 font-semibold;
  padding: 7px 7px 7px 13px;
  border-bottom: 1px solid var(--app-border);
}
.nav-header > svg { @apply size-3.5 shrink-0; color: var(--nav-accent); }
.nav-count, .nav-number {
  @apply font-medium tabular-nums text-muted-foreground;
  font-size: 11px;
}
.nav-list {
  @apply relative min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain;
  padding: 8px 7px;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--app-text-muted) 28%, transparent) transparent;
}
.nav-item {
  @apply relative flex w-full items-start text-ui-caption;
  padding: 7px 8px 7px 5px;
  border-radius: var(--ui-radius-xs);
  gap: 7px;
  color: var(--app-text-soft);
  margin-bottom: 2px;
}
.nav-item[aria-current] {
  background: color-mix(in srgb, var(--nav-line) 11%, transparent);
  color: var(--nav-accent);
}
.nav-item[aria-current] .nav-number { color: var(--nav-accent); font-weight: 650; }
.nav-number { flex: 0 0 18px; text-align: end; }
.heading-label {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  min-width: 0;
}
.chapter, .nav-item[aria-current] .heading-label { @apply font-semibold; }
.office-navigator:not(.slides) .nav-item[aria-current]::before {
  content: "";
  position: absolute;
  inset: 8px auto 8px 0;
  width: 2px;
  border-radius: var(--ui-radius-xs);
  background: var(--nav-line);
}
.nav-empty { @apply m-0 px-4 text-ui-caption text-muted-foreground; }

.slides .nav-item { padding-block: 8px; margin-bottom: 5px; }
.slides .nav-number { line-height: 1.25; }
.slide-frame {
  @apply block min-w-0 flex-1 overflow-hidden pointer-events-none;
  border-radius: 3px;
  background: var(--app-panel-muted);
  box-shadow: 0 0 0 1px var(--app-border-strong), 0 2px 4px #0c1e360a;
  color: #111827;
  text-align: left;
  font-weight: 400;
}
.nav-item[aria-current] .slide-frame { box-shadow: 0 0 0 2px var(--nav-line); }
.slide-frame :deep(.wb-pptx-canvas) { border-radius: 0; box-shadow: none; }
.slide-frame :deep(.wb-pptx-chart) { width: 100%; height: 100%; }
</style>
