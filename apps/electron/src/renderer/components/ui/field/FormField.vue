<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "../../../lib/utils";

const props = defineProps<{
  id: string;
  label: string;
  class?: HTMLAttributes["class"];
}>();
</script>

<template>
  <div
    data-slot="form-field"
    :class="cn('grid content-start gap-ui-field', props.class)"
  >
    <label :for="id" class="ui-form-label block">{{ label }}</label>
    <slot :id="id" />
  </div>
</template>
