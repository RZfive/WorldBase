<script setup lang="ts">
import { FocusScope } from "reka-ui";
import { inject } from "vue";
import { dialogFrameKey } from "../dialog/dialog-context";

const dialog = inject(dialogFrameKey, undefined);
</script>

<template>
  <!-- Keep the owner's positioning and focus policy while participating in
       Reka's nested focus stack (notably for search panels inside dialogs). -->
  <FocusScope
    as-child
    data-slot="floating-surface"
    class="ui-floating-surface"
    loop
    :trapped="Boolean(dialog)"
    @mount-auto-focus.prevent
  >
    <slot />
  </FocusScope>
</template>

<style>
.ui-floating-surface.ui-floating-surface[data-slot="floating-surface"] {
  background: var(--ui-floating);
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-panel);
  box-shadow: var(--ui-shadow-floating);
  font-family: var(--font-ui);
  font-size: 13px;
  line-height: 20px;
  color: var(--ui-ink);
}
</style>
