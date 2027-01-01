<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiButton from '../../ui/button/Button.vue'
import MessageActionTooltip from './MessageActionTooltip.vue'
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
    <MessageActionTooltip :label="t('onlineGroups.addReaction')" :disabled="open">
      <PopoverTrigger as-child>
        <UiButton variant="ghost" size="icon-xs" type="button"><UiIcon name="smile" /></UiButton>
      </PopoverTrigger>
    </MessageActionTooltip>
    <PopoverContent class="reaction-palette" side="top" :aria-label="t('onlineGroups.reactions')">
      <UiButton v-for="emoji in choices" :key="emoji" type="button" variant="ghost" size="inline"
        :aria-label="emoji" :aria-pressed="reactions.some(r => r.emoji === emoji && r.mine)" @click="choose(emoji)">
        {{ emoji }}
      </UiButton>
    </PopoverContent>
  </Popover>
  <div v-else-if="reactions.length" class="message-reactions" :class="{outgoing}" :aria-label="t('onlineGroups.reactions')">
    <UiButton v-for="reaction in reactions" :key="reaction.emoji" type="button" variant="ghost" size="inline"
      class="reaction-chip" :class="{mine: reaction.mine}" :aria-pressed="reaction.mine"
      :aria-label="`${reaction.emoji} ${reaction.count}: ${reaction.names}`" :title="reaction.names" @click="choose(reaction.emoji)">
      <span class="reaction-emoji">{{ reaction.emoji }}</span><span>{{ reaction.count }}</span>
    </UiButton>
  </div>
</template>

<style>
@reference '../../../../tailwind.css';
.reaction-palette[data-slot="popover-content"] { @apply flex w-max gap-[2px] rounded-[15px] p-[6px]; max-width: calc(100vw - 24px); border: 1px solid color-mix(in srgb, var(--ui-muted) 10%, transparent); corner-shape: squircle; box-shadow: 0 5px 20px rgb(0 0 0 / 8%); }
.reaction-palette button { display: grid; place-items: center; flex: 0 0 30px; width: 30px; height: 32px; padding: 0; border: 0; appearance: none; background: transparent; cursor: pointer; font: 21px/1 "Apple Color Emoji", "Segoe UI Emoji", sans-serif; border-radius: 9px; transition: background 120ms ease, transform 120ms ease; }
.reaction-palette button:hover { transform: translateY(-2px); }
.reaction-palette[data-slot] button:is(:hover, :focus-visible, [aria-pressed=true]) { @apply bg-ui-field; }
.message-reactions { @apply mt-1 flex flex-wrap gap-[5px]; }
.message-reactions.outgoing { @apply justify-end; }
.reaction-chip { @apply inline-flex cursor-pointer items-center gap-[5px] rounded-[10px] bg-ui-field px-2 py-[3px] text-[12px] leading-5 text-ui-muted; border: 1px solid transparent; }
.message-reactions .reaction-chip.mine { color: var(--ui-accent-ink); border-color: color-mix(in srgb, var(--ui-accent-ink) 32%, transparent); background: color-mix(in srgb, var(--ui-accent-ink) 9%, transparent); }
.reaction-emoji { font-size: 16px; font-family: 'Apple Color Emoji', 'Segoe UI Emoji', sans-serif; }
.reaction-chip:focus-visible, .reaction-palette button:focus-visible { outline: 2px solid var(--ui-accent-ink); outline-offset: 2px; }
</style>
