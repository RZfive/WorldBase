<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { EMOJI_ENTRIES, EMOJI_GROUPS } from '../emoji'

const props = defineProps<{ open: boolean; disabled?: boolean }>()
const emit = defineEmits<{ 'update:open': [open: boolean]; captureSelection: []; choose: [emoji: string]; restoreFocus: [] }>()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const query = ref('')
const category = ref('faces')
const recent = ref<string[]>([])
const grid = ref<HTMLElement | null>(null)
const storageKey = 'worldbase:emoji:recent:v1'
watch(() => props.open, open => {
  if (!open) return
  query.value = ''
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) || '[]')
    recent.value = Array.isArray(stored) ? [...new Set(stored.filter((item): item is string => typeof item === 'string' && EMOJI_ENTRIES.some(entry => entry.emoji === item)))].slice(0, 24) : []
  } catch { recent.value = [] }
  category.value = recent.value.length ? 'recent' : 'faces'
})
const entries = computed(() => {
  const search = query.value.trim().toLowerCase()
  if (search) return EMOJI_ENTRIES.filter(entry => entry.keywords.includes(search))
  if (category.value === 'recent') return recent.value.flatMap(emoji => EMOJI_ENTRIES.filter(entry => entry.emoji === emoji))
  return EMOJI_ENTRIES.filter(entry => entry.category === category.value)
})
function choose(emoji: string) {
  recent.value = [emoji, ...recent.value.filter(item => item !== emoji)].slice(0, 24)
  try { localStorage.setItem(storageKey, JSON.stringify(recent.value)) } catch { /* Storage may be unavailable. */ }
  emit('update:open', false)
  emit('choose', emoji)
}
function navigate(event: KeyboardEvent, index: number) {
  const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -8, ArrowDown: 8 }
  if (!(event.key in offsets) && event.key !== 'Home' && event.key !== 'End') return
  event.preventDefault()
  const target = event.key === 'Home' ? 0 : event.key === 'End' ? entries.value.length - 1
    : Math.max(0, Math.min(entries.value.length - 1, index + offsets[event.key]))
  grid.value?.querySelectorAll<HTMLButtonElement>('button')[target]?.focus()
}
</script>

<template>
  <div class="composer-emoji">
    <Popover :open="open" @update:open="emit('update:open', $event)">
      <PopoverTrigger as-child>
        <UiButton variant="ghost" size="icon" class="emoji-trigger" :disabled="disabled" :aria-label="zh ? '表情' : 'Emoji'" :title="zh ? '表情' : 'Emoji'" @pointerdown="emit('captureSelection')" @keydown.enter="emit('captureSelection')" @keydown.space="emit('captureSelection')">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M8 14.5a4.5 4.5 0 0 0 8 0M8.5 8.5h.01M15.5 8.5h.01" /></svg>
        </UiButton>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" :side-offset="10" :collision-padding="12" class="emoji-picker" @close-auto-focus.prevent @escape-key-down="emit('restoreFocus')">
        <div class="emoji-picker-title">{{ zh ? '表情' : 'Emoji' }}<span>{{ entries.length }}</span></div>
        <UiInput as-child><input v-model="query" type="search" class="emoji-search" :placeholder="zh ? '搜索表情…' : 'Search emoji…'" :aria-label="zh ? '搜索表情' : 'Search emoji'" @keydown.down.prevent="grid?.querySelector('button')?.focus()" /></UiInput>
        <div class="emoji-categories" role="group" :aria-label="zh ? '表情分类' : 'Emoji categories'">
          <button type="button" :aria-pressed="category === 'recent' && !query" @click="category = 'recent'; query = ''">{{ zh ? '最近' : 'Recent' }}</button>
          <button v-for="group in EMOJI_GROUPS" :key="group.id" type="button" :aria-pressed="category === group.id && !query" @click="category = group.id; query = ''">{{ zh ? group.zh : group.en }}</button>
        </div>
        <div ref="grid" class="emoji-grid" :aria-label="zh ? '选择表情' : 'Choose emoji'">
          <button v-for="(entry, index) in entries" :key="entry.emoji" type="button" :aria-label="zh ? entry.zh : entry.en" :title="zh ? entry.zh : entry.en" :data-emoji="entry.emoji" @mousedown.prevent @keydown="navigate($event, index)" @click="choose(entry.emoji)">{{ entry.emoji }}</button>
        </div>
        <p v-if="!entries.length" class="emoji-empty" role="status">{{ query ? (zh ? '没有找到表情' : 'No emoji found') : (zh ? '还没有最近使用的表情' : 'No recent emoji yet') }}</p>
      </PopoverContent>
    </Popover>
  </div>
</template>

<style scoped>
.emoji-trigger { width:36px; height:36px; min-height:36px; padding:0; }
.emoji-trigger svg { width:20px; height:20px; }
.emoji-picker { width:320px; max-width:calc(100vw - 24px); padding:12px; z-index:6000; }
.emoji-picker-title { display:flex; align-items:center; justify-content:space-between; font-weight:600; margin-bottom:10px; }
.emoji-picker-title span { color:var(--ui-muted); font-size:11px; font-weight:400; }
.emoji-search { width:100%; }
.emoji-categories { display:flex; gap:3px; overflow-x:auto; padding:10px 0 8px; scrollbar-width:thin; }
.emoji-categories button { flex-shrink:0; border:0; padding:4px 6px; background:transparent; border-radius:var(--ui-radius-xs); color:var(--ui-muted); font-size:11px; cursor:pointer; }
.emoji-categories button[aria-pressed=true] { color:var(--ui-accent-ink); background:var(--ui-field); }
.emoji-grid { display:grid; grid-template-columns:repeat(8,minmax(0,1fr)); gap:2px; max-height:224px; overflow-y:auto; scrollbar-width:thin; }
.emoji-grid button { display:flex; align-items:center; justify-content:center; height:34px; padding:0; border:0; border-radius:var(--ui-radius-xs); background:transparent; font-family:'Apple Color Emoji','Segoe UI Emoji','Noto Color Emoji',sans-serif; font-size:23px; line-height:1; cursor:pointer; }
.emoji-grid button:hover { background:var(--ui-field); }
.emoji-grid button:focus-visible,.emoji-categories button:focus-visible { outline:2px solid var(--ui-focus); outline-offset:-2px; background:var(--ui-field); }
.emoji-empty { padding:16px 0; text-align:center; color:var(--ui-muted); font-size:12px; }
</style>
