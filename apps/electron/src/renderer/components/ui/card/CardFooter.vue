<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "../../../lib/utils";

const props = defineProps<{
  class?: HTMLAttributes["class"];
}>();
</script>

<template>
  <div
    data-slot="card-footer"
    :class="
      cn('flex items-center px-ui-panel [.border-t]:pt-ui-panel', props.class)
    "
  >
    <slot />
  </div>
</template>
