<script setup lang="ts">
import { usePageInteraction } from "../page-interaction";
import type { PopoverContentEmits, PopoverContentProps } from "reka-ui";
import { watch, type HTMLAttributes } from "vue";
import { reactiveOmit } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import { floatingStyles } from "../styles";
import { PopoverContent, PopoverPortal, injectPopoverRootContext, useForwardPropsEmits } from "reka-ui";

defineOptions({
  inheritAttrs: false,
});

const props = withDefaults(
  defineProps<PopoverContentProps & { class?: HTMLAttributes["class"] }>(),
  {
    align: "center",
    sideOffset: 4,
  },
);
const emits = defineEmits<PopoverContentEmits>();

const delegatedProps = reactiveOmit(props, "class");

const forwarded = useForwardPropsEmits(delegatedProps, emits);
const interactive = usePageInteraction();
const popover = injectPopoverRootContext();
watch(interactive, (active) => {
  if (!active && popover.open.value) popover.onOpenChange(false);
});
</script>

<template>
  <PopoverPortal v-if="interactive">
    <PopoverContent
      data-slot="popover-content"
      v-bind="{ ...$attrs, ...forwarded }"
      :class="
        cn(
          'data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-72 max-w-(--reka-popover-content-available-width) p-4 origin-(--reka-popover-content-transform-origin) outline-hidden',
          floatingStyles,
          props.class,
        )
      "
    >
      <slot />
    </PopoverContent>
  </PopoverPortal>
</template>
