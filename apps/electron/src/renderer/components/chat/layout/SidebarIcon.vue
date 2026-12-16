<script setup lang="ts">
import { computed } from 'vue'

/**
 * Unified stroke icon set for the conversation sidebar (design doc v1.7:
 * chrome icons are SVG-only — emoji icons are retired from list chrome).
 * Raw inner-SVG strings keep the map flat; every glyph draws with
 * currentColor so theme/hover states flow through.
 */
const ICONS: Record<string, string> = {
  // sidebar panel — collapse/expand the list
  panel: '<path  d="M4.0000 3.0000L12.0000 3.0000L12.0000 3.0000L12.4740 3.0121L12.7691 3.0484L13.0140 3.1089L13.2251 3.1934L13.4080 3.3020L13.5653 3.4347L13.6980 3.5920L13.8066 3.7749L13.8911 3.9860L13.9516 4.2309L13.9879 4.5260L14.0000 5.0000L14.0000 11.0000L13.9879 11.4740L13.9516 11.7691L13.8911 12.0140L13.8066 12.2251L13.6980 12.4080L13.5653 12.5653L13.4080 12.6980L13.2251 12.8066L13.0140 12.8911L12.7691 12.9516L12.4740 12.9879L12.0000 13.0000L4.0000 13.0000L3.5260 12.9879L3.2309 12.9516L2.9860 12.8911L2.7749 12.8066L2.5920 12.6980L2.4347 12.5653L2.3020 12.4080L2.1934 12.2251L2.1089 12.0140L2.0484 11.7691L2.0121 11.4740L2.0000 11.0000L2.0000 5.0000L2.0121 4.5260L2.0484 4.2309L2.1089 3.9860L2.1934 3.7749L2.3020 3.5920L2.4347 3.4347L2.5920 3.3020L2.7749 3.1934L2.9860 3.1089L3.2309 3.0484L3.5260 3.0121L4.0000 3.0000Z" /><path d="M6.2 3v10"/>',
  plus: '<path d="M8 3.2v9.6M3.2 8h9.6"/>',
  search: '<circle cx="7" cy="7" r="4.2"/><path d="M10.3 10.3l3.2 3.2"/>',
  close: '<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>',
  chevron: '<path d="M4.5 6.25L8 9.75l3.5-3.5"/>',
  chevronLeft: '<path d="M10 4.5L6 8l4 3.5"/>',
  folderPlus: '<path d="M2.25 4.75A1.5 1.5 0 0 1 3.75 3.25H6.2a1 1 0 0 1 .77.36l.57.7a1 1 0 0 0 .77.36h3.94a1.5 1.5 0 0 1 1.5 1.5v4.08a1.5 1.5 0 0 1-1.5 1.5H3.75a1.5 1.5 0 0 1-1.5-1.5z"/><path d="M8 6.15v3.7M6.15 8h3.7"/>',
  folder: '<path d="M2.25 5A1.5 1.5 0 0 1 3.75 3.5H6.2a1 1 0 0 1 .77.36l.57.7a1 1 0 0 0 .77.36h3.94a1.5 1.5 0 0 1 1.5 1.5v4.33a1.5 1.5 0 0 1-1.5 1.5H3.75a1.5 1.5 0 0 1-1.5-1.5z"/>',
  pin: '<path d="M9.5 2.5L13.5 6.5L10.5 7.5L8.5 11.5L7 10L4.5 12.5L6 8.5L4.5 7L8.5 5L9.5 2.5Z"/>',
  fork: '<path d="M5.5 3.2v2.6a2.5 2.5 0 0 0 2.5 2.5h0a2.5 2.5 0 0 0 2.5-2.5V3.2"/><circle cx="5.5" cy="3" r="0.01"/><circle cx="10.5" cy="3" r="0.01"/><path d="M8 8.3v4"/>',
  // identity glyphs
  robot: '<path  d="M5.0000 4.0000L11.0000 4.0000L11.0000 4.0000L11.4740 4.0121L11.7691 4.0484L12.0140 4.1089L12.2251 4.1934L12.4080 4.3020L12.5653 4.4347L12.6980 4.5920L12.8066 4.7749L12.8911 4.9860L12.9516 5.2309L12.9879 5.5260L13.0000 6.0000L13.0000 10.5000L12.9879 10.9740L12.9516 11.2691L12.8911 11.5140L12.8066 11.7251L12.6980 11.9080L12.5653 12.0653L12.4080 12.1980L12.2251 12.3066L12.0140 12.3911L11.7691 12.4516L11.4740 12.4879L11.0000 12.5000L5.0000 12.5000L4.5260 12.4879L4.2309 12.4516L3.9860 12.3911L3.7749 12.3066L3.5920 12.1980L3.4347 12.0653L3.3020 11.9080L3.1934 11.7251L3.1089 11.5140L3.0484 11.2691L3.0121 10.9740L3.0000 10.5000L3.0000 6.0000L3.0121 5.5260L3.0484 5.2309L3.1089 4.9860L3.1934 4.7749L3.3020 4.5920L3.4347 4.4347L3.5920 4.3020L3.7749 4.1934L3.9860 4.1089L4.2309 4.0484L4.5260 4.0121L5.0000 4.0000Z" /><path d="M8 1.6V4M6.4 8.2h.01M9.6 8.2h.01"/>',
  people: '<circle cx="5.6" cy="5.8" r="2.1"/><path d="M2.2 13c.5-2.3 1.8-3.4 3.4-3.4s2.9 1.1 3.4 3.4"/><path d="M10.3 4.1a2.1 2.1 0 1 1 .9 4M10.9 9.7c1.5.3 2.5 1.4 2.9 3.3"/>',
  groupPlus: '<circle cx="4.9" cy="5.6" r="1.9"/><path d="M1.6 12.9c.4-2.1 1.6-3.2 3.3-3.2s2.9 1.1 3.3 3.2"/><path d="M9.1 4a1.8 1.8 0 0 1 1.6 1.8c0 .9-.5 1.6-1.3 1.8M10.4 9.8c1.3.3 2.1 1.3 2.5 2.8"/><path d="M12.9 6.1v3.2M11.3 7.7h3.2"/>',
  bubble: '<path d="M5 3.5h6c2.1 0 2.5.4 2.5 2.5v2c0 2.1-.4 2.5-2.5 2.5H7.8c-.3 0-.5.1-.7.3l-2.5 2.3c-.4.4-.6.3-.6-.3v-1.7c0-.4-.1-.6-.5-.6-1 0-1-.8-1-2.5V6c0-2.1.4-2.5 2.5-2.5Z"/>',
  target: '<circle cx="8" cy="8" r="5.2"/><circle cx="8" cy="8" r="1.9"/>',
  // grouping-mode switcher + group actions
  clock: '<circle cx="8" cy="8" r="5.4"/><path d="M8 5v3.1l2.1 1.3"/>',
  cube: '<path d="M8 1.8l5.2 3v6.4l-5.2 3-5.2-3V4.8z"/><path d="M2.8 4.8L8 7.8l5.2-3M8 7.8v6.4"/>',
  arrowUpRight: '<path d="M5.5 10.5L10.5 5.5M6.2 5.5h4.3v4.3"/>',
  code: '<path d="M4.8 4.8 1.6 8l3.2 3.2m6.4-6.4L14.4 8l-3.2 3.2M9.3 2.8 6.7 13.2"/>',
  pencil: '<path d="M3 13l.7-2.8 6.8-6.8a1.1 1.1 0 0 1 1.6 0l.5.5a1.1 1.1 0 0 1 0 1.6L5.8 12.3z"/>',
  settings: '<path d="M2.5 4.6h11M2.5 8h11M2.5 11.4h11"/><circle cx="6.1" cy="4.6" r="1.3"/><circle cx="9.9" cy="8" r="1.3"/><circle cx="5.5" cy="11.4" r="1.3"/>',
  // three-dot overflow entry (group settings drawer); solid dots, so no stroke
  more: '<circle cx="3.3" cy="8" r="1.25" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none"/><circle cx="12.7" cy="8" r="1.25" fill="currentColor" stroke="none"/>',
  // AI organize (folder mode)
  wand: '<path d="M3 13l7.2-7.2M9.4 3.2l.55 1.25 1.25.55-1.25.55-.55 1.25-.55-1.25-1.25-.55 1.25-.55zM12.9 8.1l.4.9.9.4-.9.4-.4.9-.4-.9-.9-.4.9-.4z"/>'
}

const props = withDefaults(defineProps<{
  name: string
  size?: number
}>(), {
  size: 16
})

const inner = computed(() => ICONS[props.name] ?? '')
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.3"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    v-html="inner"
  />
</template>
