<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  DropdownMenuRoot, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuPortal, DropdownMenuItem,
} from 'reka-ui'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import { floatingStyles } from '../../ui/styles'
import type { ThreadMemory } from '../panel/thread-memory.js'

const props = defineProps<{ control: ThreadMemory }>()
const emit = defineEmits<{ manage: [] }>()
const { t } = useI18n()
const modes = ['normal', 'readOnly', 'off'] as const
const provided = computed(() => {
  const review = props.control.review
  if (!review?.useMemory || !review.updateMemory || !review.provided) return ''
  const counts = review.provided
  return (['user', 'agent', 'project', 'inferred'] as const)
    .filter(scope => (counts[scope] || 0) > 0)
    .map(scope => t('settings.memory.thread.supplied.' + scope, { n: counts[scope] }))
    .join(' · ')
})
</script>

<template>
  <DropdownMenuRoot v-if="control.available" :open="control.open" @update:open="control.open = $event">
    <DropdownMenuTrigger as-child>
      <UiButton type="button" variant="ghost" size="icon-sm" class="thread-memory-trigger"
        :class="{ 'text-ui-accent-ink': control.mode && control.mode !== 'normal' }"
        :aria-busy="control.changing || control.loading"
        :aria-label="t('settings.memory.thread.title')"
        :title="control.failed ? t('settings.memory.thread.failed') : [t('settings.memory.thread.title'), control.mode && t('settings.memory.thread.' + control.mode)].filter(Boolean).join(' · ')">
        <UiIcon :name="control.failed ? 'refresh' : control.mode === 'normal' || !control.mode ? 'brain' : 'shield'" />
      </UiButton>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent :side-offset="6" align="end" :collision-padding="8"
        :class="[floatingStyles, 'thread-memory-menu w-72 max-w-[calc(100vw-16px)] max-h-[var(--reka-dropdown-menu-content-available-height)] overflow-y-auto p-1']">
        <p class="mx-2 my-1 text-ui-caption font-medium text-ui-muted">{{ t('settings.memory.thread.title') }}</p>
        <DropdownMenuItem v-for="mode in modes" :key="mode" as-child :disabled="control.blocked || control.loading"
          @select.prevent="control.select(mode)">
          <UiButton variant="ghost" size="row" type="button" class="w-full justify-start" :aria-pressed="control.mode === mode"
            :data-memory-mode="mode" :disabled="control.blocked || control.loading">
            <UiIcon name="check" :class="{ invisible: mode !== control.mode }" />{{ t('settings.memory.thread.' + mode) }}
          </UiButton>
        </DropdownMenuItem>
        <p class="m-2 whitespace-normal text-ui-caption text-ui-muted">{{ t('settings.memory.thread.hint') }}</p>
        <template v-if="control.review && control.mode === 'normal'">
          <p v-if="!control.review.useMemory || !control.review.updateMemory" class="mx-2 my-2 whitespace-normal text-ui-caption text-ui-muted">
            {{ t('settings.memory.control.' + (!control.review.useMemory ? (control.review.updateMemory ? 'learnOnly' : 'readOff') : 'writePaused')) }}
          </p>
          <section v-if="provided" class="provided-memory mx-2 my-2 whitespace-normal">
            <p class="text-ui-caption text-ui-muted">{{ t('settings.memory.thread.provided') }}</p>
            <p class="mt-1 tabular-nums">{{ provided }}</p>
          </section>
          <section v-if="control.review.useMemory && control.review.recent.length" class="recent-memory mx-2 my-2">
            <p class="text-ui-caption text-ui-muted">{{ t('settings.memory.thread.recent') }}</p>
            <div v-for="(item, index) in control.review.recent" :key="index" class="mt-2">
              <span class="block text-ui-caption text-ui-muted"><template v-if="item.scopeType === 'agent'">{{ t('settings.memory.scopes.agent') }} · </template>{{ t('settings.memory.overview.kinds.' + item.category) }}<template v-if="item.revision > 1"> · {{ t('settings.memory.overview.version', { n: item.revision }) }}</template></span>
              <p class="line-clamp-2 whitespace-normal break-words" :title="item.summary">{{ item.summary }}</p>
            </div>
          </section>
        </template>
        <DropdownMenuItem as-child @select="emit('manage')">
          <UiButton type="button" variant="ghost" size="row" data-memory-manage class="w-full justify-start">
            <UiIcon name="settings" />{{ t('settings.memory.thread.manage') }}
          </UiButton>
        </DropdownMenuItem>
        <p v-if="control.failed" role="alert" class="m-2 whitespace-normal text-ui-caption text-ui-danger">{{ t('settings.memory.thread.failed') }}</p>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
