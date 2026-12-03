<script setup lang="ts">
import type { CheckboxRootEmits, CheckboxRootProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { Primitive } from "reka-ui";
import { Check as LucideCheck } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const Check = superellipseIcon(LucideCheck)
import { reactiveOmit } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import { CheckboxIndicator, CheckboxRoot, useForwardPropsEmits } from "reka-ui";

const props = defineProps<
  CheckboxRootProps & { class?: HTMLAttributes["class"]; asChild?: boolean }
>();
const emits = defineEmits<CheckboxRootEmits>();

const delegatedProps = reactiveOmit(props, "class", "asChild");

const forwarded = useForwardPropsEmits(delegatedProps, emits);
</script>

<template>
  <Primitive
    v-if="asChild"
    as-child
    data-slot="checkbox"
    class="ui-native-check"
    ><slot
  /></Primitive>
  <CheckboxRoot
    v-else
    v-slot="slotProps"
    data-slot="checkbox"
    v-bind="forwarded"
    :class="
      cn(
        `peer relative inline-flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--ui-radius-xs)] border border-ui-check-border bg-ui-field p-0 leading-none text-primary-foreground transition-colors data-[state=checked]:border-ui-primary data-[state=checked]:bg-ui-primary data-[state=indeterminate]:border-ui-primary data-[state=indeterminate]:bg-ui-primary outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-focus aria-invalid:border-destructive disabled:cursor-not-allowed disabled:opacity-50 after:absolute after:-inset-2 after:content-['']`,
        props.class,
      )
    "
  >
    <CheckboxIndicator
      data-slot="checkbox-indicator"
      class="grid size-full place-items-center text-current transition-none"
    >
      <slot v-bind="slotProps">
        <Check class="size-3" :stroke-width="2.5" />
      </slot>
    </CheckboxIndicator>
  </CheckboxRoot>
</template>

<style>
input.ui-native-check[type="checkbox"] {
  appearance: none;
  box-sizing: border-box;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  margin: 0;
  padding: 0;
  border: 1px solid var(--ui-check-border);
  border-radius: var(--ui-radius-xs);
  background: var(--ui-field) center / 12px 12px no-repeat;
  cursor: pointer;
}
input.ui-native-check[type="checkbox"]:checked,
input.ui-native-check[type="checkbox"]:indeterminate {
  border-color: var(--ui-primary);
  background-color: var(--ui-primary);
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m5 12 4 4L19 6'/%3E%3C/svg%3E");
}
input.ui-native-check[type="checkbox"]:indeterminate {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='2.5' stroke-linecap='round'%3E%3Cpath d='M5 12h14'/%3E%3C/svg%3E");
}
input.ui-native-check[type="checkbox"]:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: 2px;
}
input.ui-native-check[type="checkbox"]:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
