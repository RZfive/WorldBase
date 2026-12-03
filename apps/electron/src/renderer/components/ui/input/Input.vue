<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { SearchIcon as LucideSearchIcon } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const SearchIcon = superellipseIcon(LucideSearchIcon)
import { useSlots } from "vue";
import { useVModel } from "@vueuse/core";
import { cn } from "../../../lib/utils";
import { Primitive } from "reka-ui";
import { fieldStyles } from "../styles";

defineOptions({ inheritAttrs: false });

const props = defineProps<{
  defaultValue?: string | number;
  modelValue?: string | number;
  class?: HTMLAttributes["class"];
  asChild?: boolean;
  variant?: "default" | "search";
}>();

const emits = defineEmits<{
  (e: "update:modelValue", payload: string | number): void;
}>();

function focusSearchInput(event: MouseEvent) {
  if ((event.target as HTMLElement).closest('button')) return;
  (event.currentTarget as HTMLElement).querySelector('input')?.focus();
}
const slots = useSlots();
const composedStyles = () => {
  const type = slots.default?.()[0]?.props?.type;
  return ["file", "range", "color", "hidden", "checkbox", "radio"].includes(
    type,
  )
    ? "ui-field"
    : fieldStyles;
};

const modelValue = useVModel(props, "modelValue", emits, {
  passive: true,
  defaultValue: props.defaultValue,
});
</script>

<template>
  <!-- Composition keeps native v-model modifiers, IME events and DOM refs. -->
  <div v-if="variant === 'search'" @click="focusSearchInput" data-slot="search-field" :class="cn('ui-search-field', props.class)">
    <SearchIcon class="ui-search-icon" aria-hidden="true" />
    <Primitive v-if="asChild" as-child v-bind="$attrs" data-slot="input" data-variant="search" class="ui-search-control"><slot /></Primitive>
    <input v-else v-bind="$attrs" v-model="modelValue" data-slot="input" data-variant="search" class="ui-search-control" type="search" />
    <slot name="trailing" />
  </div>
  <Primitive
    v-else-if="asChild"
    v-bind="$attrs"
    as-child
    data-slot="input"
    :class="cn(composedStyles(), props.class)"
  >
    <slot />
  </Primitive>
  <input
    v-else
    v-bind="$attrs"
    v-model="modelValue"
    data-slot="input"
    :class="
      cn(
        fieldStyles,
        'file:inline-flex file:border-0 file:bg-transparent file:text-ui-body file:font-medium',
        props.class,
      )
    "
  />
</template>

<style>
.ui-search-field[data-slot='search-field'] { display:flex; align-items:center; gap:8px; height:36px; min-width:0; padding:0 12px; border:0; border-radius: var(--ui-radius-control); background:var(--ui-field); color:var(--ui-ink); transition:background-color 140ms; }
.ui-search-field[data-slot='search-field']:focus-within { background:var(--ui-field-hover); }
.ui-search-field .ui-search-icon { flex:0 0 16px; width:16px; height:16px; color:var(--ui-muted); }
.ui-search-field .ui-search-control[data-slot='input'] { flex:1 1 auto; width:100%; min-width:0; height:100%; margin:0; padding:0; border:0; border-radius: 0; outline:none; box-shadow:none; background:transparent; color:var(--ui-ink); font-family:var(--font-ui); font-size:13px; font-weight:400; line-height:20px; }
.ui-search-field .ui-search-control::placeholder { color:var(--ui-muted); }
.ui-search-field .ui-search-control::-webkit-search-cancel-button { display:none; }
.ui-search-field > button { flex-shrink:0; width:24px; height:24px; padding:0; border-radius: var(--ui-radius-sm); }
</style>
