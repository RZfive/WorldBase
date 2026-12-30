<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import type { ChatMessage } from '../types'
import { buildFollowupSuggestions, followupSuggestionsEnabled, type FollowupAction } from './followup-suggestions'

const props = defineProps<{ messages: ChatMessage[]; conversationId: string }>()
const emit = defineEmits<{ draft: [text: string] }>()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const collapsed = ref(false)
const explaining = ref(false)
const suggestions = computed(() => props.conversationId && followupSuggestionsEnabled.value
  ? buildFollowupSuggestions(props.messages, locale.value)
  : null)

watch([() => props.conversationId, () => props.messages.at(-1), followupSuggestionsEnabled], () => {
  collapsed.value = false
  explaining.value = false
})

function choose (item: FollowupAction) {
  if (!suggestions.value?.items.includes(item)) return
  emit('draft', item.text)
}
</script>

<template>
  <section v-if="suggestions" class="chat-followups" :aria-label="zh ? '管家建议' : 'Suggested next steps'">
    <div class="followup-row">
      <UiButton v-if="collapsed" type="button" variant="ghost" size="xs"
        :aria-expanded="false" @click="collapsed = false">
        <UiIcon name="sparkles" />{{ zh ? '展开建议' : 'Show suggestions' }}
      </UiButton>
      <template v-else>
        <UiButton type="button" variant="ghost" size="xs" class="followup-heading"
          :aria-expanded="explaining" :title="zh ? '为什么推荐？' : 'Why these suggestions?'"
          :aria-label="zh ? '管家建议，为什么推荐？' : 'Why these suggestions?'"
          @click="explaining = !explaining">
          <UiIcon name="sparkles" class="text-ui-accent" />
          <span>{{ zh ? '管家建议' : 'Next steps' }}</span>
          <UiIcon name="info" />
        </UiButton>
        <UiButton v-for="(item,index) in suggestions.items" :key="item.label" type="button"
          :variant="index === 0 ? 'secondary' : 'card'" size="sm" class="followup-action"
          :class="{ first: index === 0 }"
          :title="zh ? '填入草稿，发送前可修改' : 'Insert a draft to review before sending'"
          @click="choose(item)">
          <UiIcon :name="item.icon" />{{ item.label }}
        </UiButton>
        <UiButton type="button" variant="ghost" size="icon-xs"
          :aria-label="zh ? '收起建议' : 'Hide suggestions'" :title="zh ? '收起建议' : 'Hide suggestions'"
          @click="collapsed = true; explaining = false">
          <UiIcon name="x" />
        </UiButton>
      </template>
    </div>
    <div v-if="explaining && !collapsed" class="followup-reason">
      <p>{{ suggestions.reason }} {{ zh
        ? '建议由本机根据最近的对话生成。点击只会填写草稿，不会自动发送。'
        : 'Suggestions use recent messages on this device. Selecting one fills in a draft for you to review before sending.' }}</p>
      <UiButton type="button" variant="ghost" size="xs" @click="followupSuggestionsEnabled = false">
        {{ zh ? '关闭所有对话建议' : 'Turn off all suggestions' }}
      </UiButton>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.chat-followups {
  @apply mx-auto min-w-0 flex-none;
  width: min(100%, var(--chat-final-track-width, 100%), var(--chat-message-track-max, 1080px));
  container: followups / inline-size;
}
.followup-row, .followup-reason { @apply flex flex-wrap items-center gap-2; }
.followup-heading { @apply px-1; }
.followup-action { @apply max-w-full whitespace-normal text-ui-caption; }
.followup-action.first { @apply bg-(--app-accent-soft) text-ui-accent hover:bg-ui-field-hover; }
.followup-reason { @apply mt-2 text-ui-caption text-ui-muted; }
.followup-reason p { flex: 1 1 260px; margin: 0; line-height: 1.65; }
@container followups (max-width: 520px) {
  .followup-row { gap: 5px; }
  .followup-heading span, .followup-heading :deep([data-icon='info']) { display: none; }
  .followup-action { padding-inline: 8px; }
}
</style>
