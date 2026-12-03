<script setup lang="ts">
import type { AcceptableValue } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { ChevronDownIcon as LucideChevronDownIcon } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const ChevronDownIcon = superellipseIcon(LucideChevronDownIcon)
import { reactiveOmit, useVModel } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import SelectControl from "./SelectControl.vue";
import { fieldStyles } from "../styles";

defineOptions({
  inheritAttrs: false,
});

const props = defineProps<{
  modelValue?: AcceptableValue | AcceptableValue[];
  class?: HTMLAttributes["class"];
  asChild?: boolean;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: AcceptableValue];
}>();

const modelValue = useVModel(props, "modelValue", emit, {
  passive: true,
  defaultValue: "",
});

const delegatedProps = reactiveOmit(props, "class", "asChild");
</script>

<template>
  <SelectControl v-if="asChild" v-bind="$attrs" :class="props.class as string"
    ><slot
  /></SelectControl>
  <div
    v-else
    class="group/native-select relative w-fit has-[select:disabled]:opacity-50"
    data-slot="native-select-wrapper"
  >
    <select
      v-bind="{ ...$attrs, ...delegatedProps }"
      v-model="modelValue"
      data-slot="native-select"
      :class="cn(fieldStyles, 'appearance-none pr-9', props.class)"
    >
      <slot />
    </select>
    <ChevronDownIcon
      class="text-ui-muted pointer-events-none absolute top-1/2 right-3.5 size-4 -translate-y-1/2 opacity-50 select-none"
      aria-hidden="true"
      data-slot="native-select-icon"
    />
  </div>
</template>
