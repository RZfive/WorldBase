<script setup lang="ts">
import { onMounted, ref } from 'vue'
import UiInput from '../ui/input/Input.vue'

defineProps<{ value: string }>()
const emit = defineEmits<{ input: [value: string]; commit: []; cancel: [] }>()
const field = ref<HTMLInputElement>()

function onKeydown (event: KeyboardEvent) {
  if (event.key !== 'Enter' && event.key !== 'Escape') return
  event.stopPropagation()
  if (event.isComposing) return
  event.preventDefault()
  if (event.key === 'Enter') emit('commit')
  else emit('cancel')
}

onMounted(() => {
  field.value?.focus()
  field.value?.select()
})
</script>

<template>
  <UiInput as-child>
    <input
      ref="field" :value="value" class="folder-rename-input min-w-0 flex-1" :aria-label="$t('common.rename')"
      @input="emit('input', ($event.target as HTMLInputElement).value)" @keydown="onKeydown" @blur="emit('commit')"
    />
  </UiInput>
</template>
