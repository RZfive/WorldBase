<script setup lang="ts">
import type { SelectTriggerProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { ChevronDown as LucideChevronDown } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const ChevronDown = superellipseIcon(LucideChevronDown)
import { reactiveOmit } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import { fieldStyles } from "../styles";
import { SelectIcon, SelectTrigger, useForwardProps } from "reka-ui";

const props = withDefaults(
  defineProps<
    SelectTriggerProps & {
      class?: HTMLAttributes["class"];
      size?: "sm" | "default";
    }
  >(),
  { size: "default" },
);

const delegatedProps = reactiveOmit(props, "class", "size");
const forwardedProps = useForwardProps(delegatedProps);
</script>

<template>
  <SelectTrigger
    data-slot="select-trigger"
    :data-size="size"
    v-bind="forwardedProps"
    :class="
      cn(
        fieldStyles,
        'flex items-center justify-between gap-2 whitespace-nowrap data-[size=sm]:h-8 data-[state=open]:bg-ui-field-hover *:data-[slot=select-value]:truncate [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*=size-])]:size-4',
        props.class,
      )
    "
  >
    <slot />
    <SelectIcon as-child>
      <ChevronDown class="size-4 opacity-50" />
    </SelectIcon>
  </SelectTrigger>
</template>
