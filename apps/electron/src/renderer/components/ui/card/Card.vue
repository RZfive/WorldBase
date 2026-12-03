<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "../../../lib/utils";

const props = defineProps<{
  class?: HTMLAttributes["class"];
}>();
</script>

<template>
  <div
    data-slot="card"
    :class="
      cn(
        'bg-ui-surface font-ui text-ui-body font-normal tracking-normal text-ui-ink flex flex-col gap-ui-section rounded-[var(--ui-radius-card)] border-0 py-ui-panel',
        props.class,
      )
    "
  >
    <slot />
  </div>
</template>
