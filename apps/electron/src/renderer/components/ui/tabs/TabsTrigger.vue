<script setup lang="ts">
import type { TabsTriggerProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { reactiveOmit } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import { focusStyles } from "../styles";
import { TabsTrigger, useForwardProps } from "reka-ui";

const props = defineProps<
  TabsTriggerProps & { class?: HTMLAttributes["class"] }
>();

const delegatedProps = reactiveOmit(props, "class");

const forwardedProps = useForwardProps(delegatedProps);
</script>

<template>
  <TabsTrigger
    data-slot="tabs-trigger"
    :class="
      cn(
        `data-[state=active]:bg-ui-surface data-[state=active]:text-ui-ink text-ui-muted inline-flex h-full flex-1 items-center justify-center gap-1.5 rounded-[var(--ui-radius-sm)] border-0 px-3 py-1 font-ui text-ui-body font-medium tracking-normal whitespace-nowrap transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 ${focusStyles}`,
        props.class,
      )
    "
    v-bind="forwardedProps"
  >
    <slot />
  </TabsTrigger>
</template>
