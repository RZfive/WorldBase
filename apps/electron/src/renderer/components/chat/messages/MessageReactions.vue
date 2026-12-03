<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiButton from '../../ui/button/Button.vue'
import type { OnlineMessageView } from '../types'

const props = defineProps<{ message: OnlineMessageView; outgoing?: boolean; triggerOnly?: boolean }>()
const emit = defineEmits<{ react: [payload: {emoji: string; active: boolean}] }>()
const { t } = useI18n()
const open = ref(false)
const choices = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🙏', '🔥']
const reactions = computed(() => choices.flatMap(emoji => {
  const peers = new Map((props.message.reactions || []).filter(r => r.active && r.emoji === emoji).map(r => [r.peerId, r.name]))
  return peers.size ? [{emoji, count: peers.size, mine: peers.has(props.message.selfPeerId || ''), names: [...peers.values()].join('、')}] : []
}))
function choose(emoji: string) {
  const mine = reactions.value.some(r => r.emoji === emoji && r.mine)
  emit('react', {emoji, active: !mine})
  open.value = false
}
</script>

<template>
  <Popover v-if="triggerOnly" v-model:open="open">
    <PopoverTrigger as-child>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('onlineGroups.addReaction')" :title="t('onlineGroups.addReaction')" ><UiIcon name="smile" /></UiButton>
    </PopoverTrigger>
    <PopoverContent class="reaction-palette" side="top" :aria-label="t('onlineGroups.reactions')">
      <button v-for="emoji in choices" :key="emoji" type="button" :aria-label="emoji" :aria-pressed="reactions.some(r => r.emoji === emoji && r.mine)" @click="choose(emoji)">{{ emoji }}</button>
    </PopoverContent>
  </Popover>
  <div v-else-if="reactions.length" class="message-reactions" :class="{outgoing}" :aria-label="t('onlineGroups.reactions')">
    <button v-for="reaction in reactions" :key="reaction.emoji" type="button" class="reaction-chip" :class="{mine: reaction.mine}" :aria-pressed="reaction.mine" :aria-label="`${reaction.emoji} ${reaction.count}: ${reaction.names}`" :title="reaction.names" @click="choose(reaction.emoji)">
      <span class="reaction-emoji">{{ reaction.emoji }}</span><span>{{ reaction.count }}</span>
    </button>
  </div>
</template>

<style>
.reaction-palette[data-slot="popover-content"] { display: flex; gap: 2px; width: max-content; max-width: calc(100vw - 24px); padding: 6px; border: 1px solid color-mix(in srgb, var(--ui-muted) 10%, transparent); border-radius: 15px; corner-shape: squircle; box-shadow: 0 5px 20px rgb(0 0 0 / 8%); }
.reaction-palette button { display: grid; place-items: center; flex: 0 0 30px; width: 30px; height: 32px; padding: 0; border: 0; appearance: none; background: transparent; cursor: pointer; font: 21px/1 "Apple Color Emoji", "Segoe UI Emoji", sans-serif; border-radius: 9px; transition: background 120ms ease, transform 120ms ease; }
.reaction-palette button:hover { transform: translateY(-2px); }
.reaction-palette button:hover, .reaction-palette button:focus-visible, .reaction-palette button[aria-pressed=true] { background: var(--ui-field); }
.message-reactions { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 4px; }
.message-reactions.outgoing { justify-content: flex-end; }
.reaction-chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border: 1px solid transparent; border-radius: 10px; background: var(--ui-field); color: var(--ui-muted); font-size: 12px; line-height: 20px; cursor: pointer; }
.reaction-chip.mine { color: var(--ui-accent-ink); border-color: color-mix(in srgb, var(--ui-accent-ink) 32%, transparent); background: color-mix(in srgb, var(--ui-accent-ink) 9%, transparent); }
.reaction-emoji { font-size: 16px; font-family: 'Apple Color Emoji', 'Segoe UI Emoji', sans-serif; }
.reaction-chip:focus-visible, .reaction-palette button:focus-visible { outline: 2px solid var(--ui-accent-ink); outline-offset: 2px; }
</style>
