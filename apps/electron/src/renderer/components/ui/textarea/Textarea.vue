<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { useVModel } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import { Primitive } from "reka-ui";
import { fieldStyles } from "../styles";

const props = defineProps<{
  class?: HTMLAttributes["class"];
  asChild?: boolean;
  defaultValue?: string | number;
  modelValue?: string | number;
}>();

const emits = defineEmits<{
  (e: "update:modelValue", payload: string | number): void;
}>();

const modelValue = useVModel(props, "modelValue", emits, {
  passive: true,
  defaultValue: props.defaultValue,
});
</script>

<template>
  <Primitive
    v-if="asChild"
    as-child
    data-slot="textarea"
    :class="cn(fieldStyles, 'h-auto min-h-24 resize-y py-2.5', props.class)"
  >
    <slot />
  </Primitive>
  <textarea
    v-else
    v-model="modelValue"
    data-slot="textarea"
    :class="
      cn(fieldStyles, 'flex h-auto min-h-24 resize-y py-2.5', props.class)
    "
  />
</template>
