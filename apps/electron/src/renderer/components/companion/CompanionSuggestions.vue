<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Lightbulb } from '@lucide/vue'
import UiButton from '../ui/button/Button.vue'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '../ui/popover'
import UiSwitch from '../ui/switch/Switch.vue'
import { followupSuggestionsEnabled } from '../chat/messages/followup-suggestions'
import type { CompanionSuggestion } from './suggestions'

defineProps<{ anchor: HTMLElement | null; suggestions: CompanionSuggestion[] }>()
const emit = defineEmits<{ draft: [text: string] }>()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const title = computed(() => zh.value ? '管家建议' : 'Companion suggestions')
const open = ref(false)
let chosen = false
function restoreFocus (event: Event) {
  // Choosing a suggestion already moved focus into the editor.
  if (chosen) event.preventDefault()
  chosen = false
}
function choose (item: CompanionSuggestion) {
  chosen = true
  open.value = false
  emit('draft', item.prompt)
}
</script>

<template>
  <Popover v-model:open="open">
    <PopoverAnchor as-child :reference="anchor ?? undefined">
      <PopoverTrigger as-child>
        <UiButton class="companion-hints" type="button" size="icon-sm" variant="ghost" :title="title" :aria-label="title">
          <Lightbulb aria-hidden="true" />
        </UiButton>
      </PopoverTrigger>
    </PopoverAnchor>
    <PopoverContent side="top" align="end" :side-offset="8" :collision-padding="12"
      class="companion-suggestions w-64 overflow-y-auto p-1.5" :aria-label="title" @close-auto-focus="restoreFocus">
      <p class="mx-2.5 my-2 text-ui-caption text-ui-muted">{{ zh ? '选一项填入草稿，发送前可修改' : 'Pick a draft to review before sending' }}</p>
      <UiButton v-for="item in suggestions" :key="item.label" class="companion-suggestion"
        variant="ghost" type="button" size="row" :title="item.prompt" @click="choose(item)">
        <component :is="item.icon" class="text-ui-accent" aria-hidden="true" /><span class="truncate">{{ item.label }}</span>
      </UiButton>
      <label class="mt-1 flex items-center justify-between gap-2 border-t border-ui-stroke px-2.5 pt-2.5 pb-1.5 text-ui-caption text-ui-muted">
        {{ zh ? '回复后建议下一步' : 'Suggest next steps after replies' }}
        <UiSwitch v-model="followupSuggestionsEnabled" />
      </label>
    </PopoverContent>
  </Popover>
</template>

<style scoped>
@reference '../../../tailwind.css';
.companion-hints { @apply text-ui-accent; }
.companion-suggestions { max-height: min(75vh, var(--reka-popover-content-available-height)); }
.companion-suggestion { @apply w-full text-ui-ink px-2.5; }
.companion-suggestion:first-of-type { @apply font-medium text-ui-accent; }
</style>
