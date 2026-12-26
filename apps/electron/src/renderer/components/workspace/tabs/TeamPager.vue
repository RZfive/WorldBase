<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronLeft, ChevronRight } from '@lucide/vue'
import Button from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'

const current = defineModel<number>({ required: true })
const props = defineProps<{ pages: number }>()
const { t } = useI18n()
const field = ref<HTMLInputElement>()
const editing = ref(false)
function edit () {
  editing.value = true
  void nextTick(() => field.value?.select())
}
function apply () {
  if (!editing.value) return
  const n = field.value?.valueAsNumber
  if (n !== undefined && Number.isInteger(n)) current.value = Math.max(0, Math.min(props.pages, n) - 1)
  editing.value = false
}
watch(() => props.pages, n => {
  current.value = Math.max(0, Math.min(current.value, n - 1))
  editing.value = false
})
</script>

<template>
  <div v-if="pages > 1" class="team-pager">
    <Button type="button" variant="ghost" size="icon-xs" :aria-label="t('team.boardPrevious')" :disabled="current === 0"
      @click="current = Math.max(0, current - 1)"><ChevronLeft /></Button>
    <UiInput v-if="editing" as-child class="jump">
      <input ref="field" type="number" min="1" :max="pages" :value="current + 1" :aria-label="t('team.jumpPage')"
        @keydown.enter.prevent="apply" @keydown.esc.prevent.stop="editing = false" @blur="apply">
    </UiInput>
    <Button v-else-if="pages >= 6" type="button" variant="ghost" size="inline" class="jump-button"
      :title="t('team.jumpPage')" :aria-label="t('team.jumpPage') + ' · ' + (current + 1) + ' / ' + pages"
      @click="edit">{{ current + 1 }} / {{ pages }}</Button>
    <span v-else aria-live="polite">{{ current + 1 }} / {{ pages }}</span>
    <Button type="button" variant="ghost" size="icon-xs" :aria-label="t('team.boardNext')" :disabled="current + 1 >= pages"
      @click="current = Math.min(pages - 1, current + 1)"><ChevronRight /></Button>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.team-pager { @apply ml-auto flex shrink-0 items-center gap-0.5 whitespace-nowrap tabular-nums; font-size:11.5px; }
.team-pager button { width:22px; height:24px; padding:0; color:var(--ui-muted); }
.team-pager button svg { width:14px; height:14px; }
.team-pager .jump-button { width:auto; padding:1px 3px; font:inherit; color:var(--ui-ink); }
.team-pager .jump { height:24px; width:44px; padding:0 2px; font-size:12px; text-align:center; }
.jump::-webkit-inner-spin-button { display:none; }
</style>
