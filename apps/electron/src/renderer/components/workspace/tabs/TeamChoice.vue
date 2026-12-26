<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronDown } from '@lucide/vue'
import Button from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { Select, SelectItem, SelectContent, SelectTrigger, SelectValue } from '../../ui/select'
import TeamPager from './TeamPager.vue'

const props = defineProps<{
  modelValue: string
  label: string
  options: Array<{ value: string; label: string; detail?: string }>
  disabledValue?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
const { t } = useI18n()
const open = ref(false)
const search = ref('')
const page = ref(0)
const size = 16
const current = computed(() => props.options.find(item => item.value === props.modelValue))
const filtered = computed(() => {
  const query = search.value.trim().toLocaleLowerCase()
  return !query ? props.options : props.options.filter(item =>
    [item.label, item.detail].some(s => s?.toLocaleLowerCase().includes(query)))
})
const shown = computed(() => filtered.value.slice(page.value * size, (page.value + 1) * size))
const list = ref<HTMLDivElement>()
watch(search, () => { page.value = 0 })
watch([search, page], () => { if (list.value) list.value.scrollTop = 0 })
watch(open, () => { search.value = ''; page.value = 0 })
function select (value: unknown) {
  if (typeof value === 'string' && value !== props.disabledValue) emit('update:modelValue', value)
  open.value = false
}
</script>

<template>
  <Select v-if="options.length <= 30" :model-value="modelValue" @update:model-value="select">
    <SelectTrigger class="w-full min-w-0" :aria-label="label"><SelectValue class="truncate" /></SelectTrigger>
    <SelectContent class="max-w-[min(80vw,420px)]">
      <SelectItem v-for="item in options" :key="item.value" :value="item.value" :disabled="item.value === disabledValue">
        {{ item.label }}
      </SelectItem>
    </SelectContent>
  </Select>
  <Popover v-else v-model:open="open">
    <PopoverTrigger as-child>
      <Button type="button" size="sm" variant="outline" class="choice-trigger" :aria-label="label" :title="current?.label">
        <span class="min-w-0 flex-1 truncate text-left">{{ current?.label || label }}</span><ChevronDown />
      </Button>
    </PopoverTrigger>
    <PopoverContent align="start" :aria-label="label" :collision-padding="12"
      class="team-choices z-[6000] flex max-h-[min(438px,80vh,var(--reka-popover-content-available-height,100vh))] w-[min(360px,85vw)] flex-col gap-1.5 p-2.5">
      <UiInput as-child variant="search">
        <input v-model="search" type="search" :placeholder="t('team.findChoice')" :aria-label="t('team.findChoice')">
      </UiInput>
      <div ref="list" class="choice-list">
        <Button v-for="item in shown" :key="item.value" size="row" type="button" variant="ghost"
          :disabled="item.value === disabledValue" :aria-pressed="modelValue === item.value"
          :title="[item.label, item.detail].filter(Boolean).join(' · ')" @click="select(item.value)">
          <span class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="truncate">{{ item.label }}</span>
            <span v-if="item.detail" class="truncate text-xs text-ui-muted">{{ item.detail }}</span>
          </span>
          <Check v-if="modelValue === item.value" />
        </Button>
        <p v-if="!shown.length" class="py-3 text-center text-xs text-ui-muted">{{ t('chatUi.subagents.noMatches') }}</p>
      </div>
      <div class="flex items-center gap-2 px-1 text-xs text-ui-muted">
        {{ t('team.choiceCount', { n: filtered.length }) }}
        <TeamPager v-model="page" :pages="Math.ceil(filtered.length / size)" />
      </div>
    </PopoverContent>
  </Popover>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.choice-trigger { @apply w-full min-w-0; font-size:12px; }
.choice-list { flex:1 1 auto; min-height:0; overflow:auto; overscroll-behavior:contain; }
.choice-list button { @apply w-full min-w-0 justify-start text-left; padding:7px; font-size:13px; }
.choice-list button[aria-pressed=true] { color:var(--ui-accent-ink); background:var(--ui-field); }
</style>
