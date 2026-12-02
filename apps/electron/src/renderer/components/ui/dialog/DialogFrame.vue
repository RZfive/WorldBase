<script setup lang="ts">
import { DialogRoot, DialogTitle } from "reka-ui";
import { provide, useId, watch } from "vue";
import { dialogFrameKey } from "./dialog-context";

const props = withDefaults(
  defineProps<{ open: boolean; escapeDismiss?: boolean }>(),
  { escapeDismiss: true },
);
const emit = defineEmits<{ close: [] }>();
const titleId = `worldbase-dialog-title-${useId()}`;
let returnFocus: HTMLElement | null = null;

watch(
  () => props.open,
  (open) => {
    if (open && typeof document !== "undefined") {
      returnFocus =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    }
  },
  { immediate: true, flush: "sync" },
);

provide(dialogFrameKey, {
  close: () => emit("close"),
  canDismissWithEscape: () => props.escapeDismiss,
  restoreFocus: () => {
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  },
});
</script>

<template>
  <DialogRoot
    :open="open"
    @update:open="
      (value) => {
        if (!value) emit('close');
      }
    "
  >
    <DialogTitle v-if="open" :id="titleId" class="sr-only"
      ><slot name="title">WorldBase</slot></DialogTitle
    >
    <slot />
  </DialogRoot>
</template>
