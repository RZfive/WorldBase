<script setup lang="ts">
import { DialogContent } from "reka-ui";
import { inject } from "vue";
import { dialogFrameKey } from "./dialog-context";

const frame = inject(dialogFrameKey);

function onEscape(event: KeyboardEvent) {
  // Existing dialogs can keep their own Escape guards (for example saving).
  event.preventDefault();
  if (frame?.canDismissWithEscape()) frame.close();
}

function onCloseAutoFocus(event: Event) {
  if (!frame) return;
  event.preventDefault();
  frame.restoreFocus();
}
</script>

<template>
  <!-- The existing surface stays the DOM root. The owning business component
       keeps outside-click policy, positioning, transitions and close guards. -->
  <DialogContent
    as-child
    data-slot="dialog-content"
    class="ui-dialog-surface"
    :aria-describedby="undefined"
    :disable-outside-pointer-events="false"
    @interact-outside.prevent
    @escape-key-down="onEscape"
    @close-auto-focus="onCloseAutoFocus"
  >
    <slot />
  </DialogContent>
</template>

<style>
.ui-dialog-surface.ui-dialog-surface[data-slot="dialog-content"][data-state] {
  background: var(--ui-floating);
  border: 0;
  box-shadow: var(--ui-shadow-floating);
  border-radius: var(--ui-radius-dialog);
  font-family: var(--font-ui);
  font-size: 13px;
  line-height: 20px;
  color: var(--ui-ink);
}
</style>
