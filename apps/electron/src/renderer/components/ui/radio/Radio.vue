<script setup lang="ts">
import { Primitive } from "reka-ui";
defineProps<{ asChild?: boolean }>();
</script>
<template>
  <Primitive as-child data-slot="radio" class="ui-native-radio"
    ><slot
  /></Primitive>
</template>
<style>
input.ui-native-radio[type="radio"] {
  appearance: none;
  box-sizing: border-box;
  width: 18px;
  height: 18px;
  margin: 0;
  padding: 0;
  flex-shrink: 0;
  border: 1px solid var(--ui-check-border);
  border-radius: 50%; corner-shape: round;
  background: var(--ui-field);
  cursor: pointer;
}
input.ui-native-radio[type="radio"]:checked {
  border-color: var(--ui-primary);
  background: radial-gradient(circle, white 0 3px, var(--ui-primary) 3.5px);
}
input.ui-native-radio[type="radio"]:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: 2px;
}
input.ui-native-radio[type="radio"]:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
