<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "../../../lib/utils";

const props = defineProps<{
  class?: HTMLAttributes["class"];
}>();
</script>

<template>
  <h3
    data-slot="card-title"
    :class="
      cn(
        'font-ui text-ui-section font-semibold tracking-normal text-ui-ink',
        props.class,
      )
    "
  >
    <slot />
  </h3>
</template>
