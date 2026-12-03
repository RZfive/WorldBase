<script setup lang="ts">
import type { SelectItemProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { Check as LucideCheck } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const Check = superellipseIcon(LucideCheck)
import { reactiveOmit } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import {
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  useForwardProps,
} from "reka-ui";

const props = defineProps<
  SelectItemProps & { class?: HTMLAttributes["class"] }
>();

const delegatedProps = reactiveOmit(props, "class");

const forwardedProps = useForwardProps(delegatedProps);
</script>

<template>
  <SelectItem
    data-slot="select-item"
    v-bind="forwardedProps"
    :class="
      cn(
        'relative flex w-full cursor-pointer items-center gap-2 rounded-[var(--ui-radius-sm)] py-2 pr-9 pl-3 font-ui text-ui-body font-normal tracking-normal text-ui-ink outline-none select-none transition-colors duration-100 data-[highlighted]:bg-ui-hover data-[state=checked]:bg-ui-primary/10 data-[state=checked]:text-ui-ink data-[disabled]:pointer-events-none data-[disabled]:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*=size-])]:size-4',
        props.class,
      )
    "
  >
    <span class="absolute right-3 flex size-3.5 items-center justify-center">
      <SelectItemIndicator>
        <slot name="indicator-icon">
          <Check class="size-4" />
        </slot>
      </SelectItemIndicator>
    </span>

    <SelectItemText>
      <slot />
    </SelectItemText>
  </SelectItem>
</template>
