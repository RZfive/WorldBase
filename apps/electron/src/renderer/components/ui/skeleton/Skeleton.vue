<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "../../../lib/utils";

interface SkeletonProps {
  class?: HTMLAttributes["class"];
}

const props = defineProps<SkeletonProps>();
</script>

<template>
  <div
    data-slot="skeleton"
    :class="
      cn(
        'animate-pulse motion-reduce:animate-none rounded-md bg-ui-primary/10',
        props.class,
      )
    "
  />
</template>
