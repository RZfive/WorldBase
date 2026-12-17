<script setup lang="ts">
import { usePageInteraction } from "../page-interaction";
import type { SelectContentEmits, SelectContentProps } from "reka-ui";
import { watch, type HTMLAttributes } from "vue";
import { reactiveOmit } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import { floatingStyles } from "../styles";
import {
  SelectContent,
  SelectPortal,
  SelectViewport,
  injectSelectRootContext,
  useForwardPropsEmits,
} from "reka-ui";
import { SelectScrollDownButton, SelectScrollUpButton } from ".";

defineOptions({
  inheritAttrs: false,
});

const props = withDefaults(
  defineProps<SelectContentProps & { class?: HTMLAttributes["class"] }>(),
  {
    position: "popper",
    sideOffset: 6,
    align: "start",
  },
);
const emits = defineEmits<SelectContentEmits>();

const delegatedProps = reactiveOmit(props, "class");

const forwarded = useForwardPropsEmits(delegatedProps, emits);
const interactive = usePageInteraction();
const select = injectSelectRootContext();
watch(interactive, (active) => {
  if (!active && select.open.value) select.onOpenChange(false);
});
</script>

<template>
  <SelectPortal v-if="interactive">
    <SelectContent
      data-slot="select-content"
      v-bind="{ ...$attrs, ...forwarded }"
      :class="
        cn(
          floatingStyles,
          'relative z-50 max-h-(--reka-select-content-available-height) min-w-[8rem] overflow-hidden data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 duration-150',
          props.class,
        )
      "
    >
      <SelectScrollUpButton />
      <SelectViewport
        :class="
          cn(
            'max-h-64 p-1.5',
            position === 'popper' &&
              'w-full min-w-(--reka-select-trigger-width)',
          )
        "
      >
        <slot />
      </SelectViewport>
      <SelectScrollDownButton />
    </SelectContent>
  </SelectPortal>
</template>
