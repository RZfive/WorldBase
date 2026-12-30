<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight } from '@lucide/vue'
import UiButton from '../ui/button/Button.vue'
import CompanionAvatar from './CompanionAvatar.vue'
import type { CompanionState } from './activity'
import type { CompanionSuggestion } from './suggestions'

const props = defineProps<{ state: CompanionState; pending: number; suggestions: CompanionSuggestion[] }>()
const emit = defineEmits<{ activity: []; draft: [text: string] }>()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const greeting = computed(() => {
  const hour = new Date().getHours()
  if (zh.value) {
    const hello = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好'
    return hello + '，今天先做什么？'
  }
  return 'What can I take care of?'
})
const update = computed(() => {
  const n = props.pending
  if (n) return zh.value ? '有 ' + n + ' 件事等你处理' : n + (n === 1 ? ' item needs you' : ' items need you')
  if (props.state === 'busy') return zh.value ? '查看正在进行的工作' : 'See work in progress'
  return ''
})
</script>

<template>
  <div class="companion-intro">
    <CompanionAvatar :size="104" :state="state" active />
    <h2>{{ greeting }}</h2>
    <UiButton v-if="update" size="sm" variant="ghost" class="text-ui-accent" @click="emit('activity')">
      {{ update }}<ChevronRight aria-hidden="true" />
    </UiButton>
    <p v-else>{{ zh ? '告诉我你想做什么，我会查找相关对话和项目，在这里汇报进展。' : 'Tell me your goal. I’ll find the right chats and projects and follow up here.' }}</p>
    <div class="companion-starters">
      <UiButton v-for="item in suggestions.slice(0, 3)" :key="item.label" size="sm" variant="card"
        :title="item.prompt" @click="emit('draft', item.prompt)">
        <component :is="item.icon" class="text-ui-accent" aria-hidden="true" /><span class="truncate">{{ item.label }}</span>
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';
.companion-intro { @apply flex flex-col items-center gap-2 px-4 text-center text-ui-ink; }
.companion-intro h2 { @apply mt-6 mb-0 font-semibold; font-size: clamp(21px, 2.2vw, 26px); letter-spacing: -.02em; }
.companion-intro p { @apply m-0 text-ui-body text-ui-muted; line-height: 2; }
.companion-starters { @apply mt-4 flex flex-wrap items-center justify-center gap-2; }
.companion-starters button { @apply rounded-full px-3.5; max-width: min(100%, 248px); height: 36px; }
</style>
