<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, Clapperboard, Film, LayoutGrid, Plus, Scissors } from '@lucide/vue'
import { useCanvasHost } from '../host-ui'
import type { CanvasNode, CanvasEdge } from '../document'
import { vPoster } from './shot-poster'

const props = defineProps<{
  sequence: CanvasNode
  sequences: CanvasNode[]
  items: { node: CanvasNode; edge: CanvasEdge; poster?: string }[]
  active: string
  canAdd: boolean
}>()
const emit = defineEmits<{
  select: [id: string]
  sequence: [id: string]
  move: [id: string, offset: number]
  open: [mode: 'board' | 'cut', shot?: string]
  stage: [id: string]
  add: []
  close: []
}>()
const { ui: { UiButton, UiNativeSelect } } = useCanvasHost()
const { locale } = useI18n()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const strip = ref<HTMLElement>()
const dragged = ref('')
const over = ref('')
const activeItem = computed(() => props.items.find(item => item.node.id === props.active) ?? props.items[0])
function drop (index: number) {
  const from = props.items.findIndex(item => item.edge.id === dragged.value)
  if (from >= 0 && from !== index) emit('move', dragged.value, index - from)
  over.value = dragged.value = ''
}
function scroll (event: WheelEvent) {
  if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || !strip.value) return
  strip.value.scrollLeft += event.deltaY
}
function reveal () {
  void nextTick(() => strip.value?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
}
watch([activeItem, () => props.items.length], reveal, { immediate: true })
</script>
<template>
  <section class="canvas-reel" :aria-label="say('画布分镜带', 'Canvas shot strip')">
    <div class="reel-heading">
      <UiNativeSelect as-child><select :value="sequence.id" :aria-label="say('分镜序列', 'Storyboard')" @change="emit('sequence', ($event.target as HTMLSelectElement).value)">
        <option v-for="item in sequences" :key="item.id" :value="item.id">{{ item.title }}</option>
      </select></UiNativeSelect>
      <UiButton size="xs" variant="ghost" @click="emit('open', 'board', activeItem?.node.id)"><LayoutGrid />{{ say('管理分镜', 'Storyboard') }} · {{ items.length }}</UiButton>
    </div>
    <div ref="strip" class="strip" @wheel.prevent="scroll">
      <UiButton v-for="(item, i) in items" :key="item.edge.id" variant="custom" class="still" :class="{ over: over === item.edge.id }"
        :aria-label="item.node.title" :aria-current="activeItem === item" draggable="true" :title="item.node.title + say(' · 双击编辑', ' · Double-click to edit')"
        @dragstart="dragged = item.edge.id; $event.dataTransfer?.setData('text/plain', dragged)" @dragend="dragged = over = ''"
        @dragover.prevent="over = item.edge.id" @dragleave="over = ''" @drop.prevent="drop(i)"
        @click="emit('select', item.node.id)" @dblclick="emit('open', 'board', item.node.id)">
        <video v-if="item.node.src" v-poster="item.node.src" muted preload="metadata" playsinline />
        <img v-else-if="item.poster" :src="item.poster" alt="" draggable="false">
        <Film v-else :size="18" />
        <b>{{ String(i + 1).padStart(2, '0') }}</b><span>{{ item.node.title }}</span>
      </UiButton>
      <UiButton variant="custom" class="append" @click="emit('add')"><Plus :size="15" />{{ canAdd ? say('加入所选', 'Add selection') : say('新建镜头', 'New shot') }}</UiButton>
    </div>
    <div class="reel-actions">
      <UiButton v-if="activeItem" size="xs" variant="secondary" @click="emit('stage', activeItem.node.id)"><Clapperboard />{{ say('导演台', 'Stage') }}</UiButton>
      <UiButton size="xs" variant="default" @click="emit('open', 'cut', activeItem?.node.id)"><Scissors />{{ say('剪辑', 'Edit') }}</UiButton>
    </div>
    <UiButton size="icon-xs" variant="ghost" :aria-label="say('收起分镜带', 'Hide shot strip')" @click="emit('close')"><ChevronDown /></UiButton>
  </section>
</template>
<style scoped>
.canvas-reel { display: flex; align-items: center; padding: 10px 14px; gap: 12px; background: var(--ui-surface); border-top: 1px solid var(--ui-stroke); }
.reel-heading, .reel-actions { display: grid; gap: 5px; }
.reel-heading { width: clamp(120px, 15cqi, 190px); }
.reel-heading :deep([data-native-select-trigger]) { width: 100%; height: 28px; font-weight: 600; }
.reel-heading button { justify-content: flex-start; }
.strip { display: flex; overflow-x: auto; flex: 1; gap: 7px; padding: 3px; scrollbar-width: thin; }
.still, .append { position: relative; display: grid; place-items: center; flex: 0 0 112px; height: 63px; border-radius: 6px; cursor: pointer; background: var(--ui-field); color: var(--ui-muted); }
.still { overflow: hidden; border: 0; padding: 0; appearance: none; }
.still[aria-current=true], .still.over { outline: 2px solid var(--ui-accent-ink); outline-offset: 1px; }
.still.over { outline-style: dashed; }
.still > * { pointer-events: none; }
.still img, .still video { position: absolute; width: 100%; height: 100%; inset: 0; object-fit: cover; }
.still b { position: absolute; left: 4px; top: 4px; font: 10px var(--studio-mono); color: white; background: #000a; padding: 2px 4px; border-radius: 3px; }
.still span { position: absolute; bottom: 0; left: 0; width: 100%; padding: 9px 6px 4px; font-size: 10px; color: white; background: linear-gradient(transparent,#000c); text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.append { font-size: 11px; border: 1px dashed var(--app-border-strong); background: transparent; align-content: center; gap: 4px; }
.append:hover, .still:hover { color: var(--ui-ink); background: var(--ui-field-hover); }
@container (max-width: 650px) {
  .canvas-reel { gap: 6px; padding: 7px; }
  .reel-heading { width: 106px; }
  .still, .append { flex-basis: 86px; height: 54px; }
}
</style>
