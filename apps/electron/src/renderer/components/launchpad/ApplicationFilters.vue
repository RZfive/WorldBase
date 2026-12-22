<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import { appKinds, type LibraryFilter } from './library'

defineProps<{
  modelValue: LibraryFilter
  counts: Record<LibraryFilter, number>
  showWeb?: boolean
  projectsOnly?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: LibraryFilter] }>()
const { t } = useI18n()
const filters = ['all', ...appKinds, 'web'] as const
</script>

<template>
  <div class="library-filters" role="group" :aria-label="t('appLibrary.filter')">
    <template v-for="kind in filters" :key="kind">
      <UiButton
        v-if="(kind !== 'web' || showWeb) && (kind !== 'light' || !projectsOnly)"
        variant="ghost" size="sm" type="button" class="filter" :data-kind="kind"
        :aria-pressed="modelValue === kind" @click="emit('update:modelValue', kind)"
      >
        {{ t('appLibrary.kind.' + kind) }}
        <span>{{ counts[kind] }}</span>
      </UiButton>
    </template>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';
.library-filters { @apply flex min-w-0 flex-wrap items-center gap-1; }
.filter { @apply gap-1.5 rounded-full px-3; }
.filter span { @apply text-ui-caption tabular-nums opacity-75; }
.filter[aria-pressed=true] { @apply bg-(--app-accent-soft) text-ui-accent; }
.filter[aria-pressed=true] span { @apply opacity-100; }
.filter[data-kind=web] { @apply ml-1; }
</style>
