<script setup lang="ts">
import { inject, onBeforeUnmount, onMounted, ref } from 'vue'
import { messageBubbleContext } from './message-bubble-context'

const props = withDefaults(defineProps<{
  enter?: boolean
  outgoing?: boolean
  messageKey: string
  emojiCount?: number
}>(), {enter: false, outgoing: true})
const root = ref<HTMLElement | null>(null)
const entering = ref(false)
const context = inject(messageBubbleContext, {played: new Set<string>(), lastStartedAt: -Infinity})
const preparing = ref(Boolean(props.enter && !context.played.has(props.messageKey)
  && typeof window !== 'undefined' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches))
let animation: Animation | null = null

function finish(): void {
  animation?.cancel()
  animation = null
  entering.value = false
  preparing.value = false
  window.removeEventListener('wheel', finish)
  window.removeEventListener('resize', finish)
  document.removeEventListener('visibilitychange', visibilityChanged)
}
function visibilityChanged(): void {
  if (document.visibilityState === 'hidden') finish()
}

onMounted(() => {
  if (!props.enter || !root.value?.animate || context.played.has(props.messageKey)
    || window.matchMedia('(prefers-reduced-motion: reduce)').matches || document.visibilityState === 'hidden') { preparing.value = false; return }
  context.played.add(props.messageKey)
  const now = performance.now()
  const duration = now - context.lastStartedAt < 1400 ? 520 : 660
  context.lastStartedAt = now
  const transformOrigin = props.outgoing ? '100% 0%' : '0% 0%'
  entering.value = true
  animation = root.value.animate([
    {offset: 0, transform: 'scale(0.6)', transformOrigin, opacity: 1, easing: 'cubic-bezier(0.22, 0.8, 0.25, 1)'},
    {offset: 0.46, transform: 'scale(1.07)', transformOrigin, opacity: 1, easing: 'cubic-bezier(0.4, 0, 0.2, 1)'},
    {offset: 0.68, transform: 'scale(0.98)', transformOrigin, opacity: 1, easing: 'cubic-bezier(0.16, 1, 0.3, 1)'},
    {offset: 0.84, transform: 'scale(1.008)', transformOrigin, opacity: 1, easing: 'cubic-bezier(0.16, 1, 0.3, 1)'},
    {offset: 1, transform: 'scale(1)', transformOrigin, opacity: 1},
  ], {duration, fill: 'both'})
  preparing.value = false
  window.addEventListener('wheel', finish, {passive: true})
  window.addEventListener('resize', finish)
  document.addEventListener('visibilitychange', visibilityChanged)
  void animation.finished.then(finish, finish)
})
onBeforeUnmount(finish)
</script>

<template>
  <div ref="root" class="message-bubble" :class="{incoming: !outgoing, 'emoji-only': Boolean(emojiCount), 'enter-preparing': preparing}" data-message-bubble :data-send-pop="entering ? 'entering' : undefined">
    <slot />
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.message-bubble.message-output {
  width: fit-content;
  max-width: min(100%, var(--chat-user-bubble-max, 640px));
  margin-left: auto;
  padding: 7px 11px;
  border: 0;
  border-radius: var(--ui-radius-panel) var(--ui-radius-xs) var(--ui-radius-panel) var(--ui-radius-panel);
  @apply [background:var(--ui-chat-bubble-outgoing)] text-(--app-text-strong);
  box-shadow: none;
}
.message-bubble.enter-preparing { transform:scale(.6); transform-origin:100% 0%; }
.message-bubble.incoming.enter-preparing { transform-origin:0% 0%; }
.message-bubble.message-output.incoming {
  background: var(--ui-chat-bubble);
  margin-left: 0;
  border-radius: var(--ui-radius-xs) var(--ui-radius-panel) var(--ui-radius-panel) var(--ui-radius-panel);
}
.message-bubble.message-output.emoji-only {
  background: transparent;
  font-size: clamp(36px, calc(var(--chat-font-size, 16px) * 2.5), 52px);
  font-family: 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif;
  line-height: 1.3;
  padding: 5px 8px;
}
.message-bubble.emoji-only :deep(.markdown-body) {
  font-size: inherit;
  line-height: inherit;
}
</style>
