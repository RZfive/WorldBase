<script setup lang="ts">
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'

defineProps<{ label: string; disabled?: boolean; keepOnClick?: boolean }>()
</script>

<template>
  <Tooltip :disabled="disabled" :disable-closing-trigger="keepOnClick">
    <TooltipTrigger as-child :aria-label="label">
      <slot />
    </TooltipTrigger>
    <TooltipContent side="top" :side-offset="6" :collision-padding="8" :aria-label="label" hide-arrow hide-when-detached
      class="message-action-tooltip pointer-events-none select-none whitespace-nowrap rounded-lg bg-neutral-900 px-2.5 py-1 text-white shadow-sm motion-reduce:animate-none dark:bg-neutral-100 dark:text-neutral-900">
      {{ label }}
    </TooltipContent>
  </Tooltip>
</template>
