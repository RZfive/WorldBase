<script setup lang="ts">
import type { TabsListProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { reactiveOmit } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import { TabsList } from "reka-ui";

const props = defineProps<
  TabsListProps & { class?: HTMLAttributes["class"] }
>();

const delegatedProps = reactiveOmit(props, "class");
</script>

<template>
  <TabsList
    data-slot="tabs-list"
    v-bind="delegatedProps"
    :class="
      cn(
        'bg-ui-field text-ui-muted inline-flex h-10 w-fit items-center justify-center gap-1 rounded-[var(--ui-radius-control)] p-1',
        props.class,
      )
    "
  >
    <slot />
  </TabsList>
</template>
