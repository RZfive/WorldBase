<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "../../../lib/utils";

const props = defineProps<{
  class?: HTMLAttributes["class"];
}>();
</script>

<template>
  <p
    data-slot="card-description"
    :class="
      cn(
        'font-ui text-ui-caption font-normal tracking-normal text-ui-muted',
        props.class,
      )
    "
  >
    <slot />
  </p>
</template>
