<script setup lang="ts">
import { computed } from 'vue'
import { UI_ICONS, uiIconName } from '../../../lib/ui-icons'
const props = defineProps<{ name: string }>()
const icon = computed(() => UI_ICONS[uiIconName(props.name)])
</script>
<template>
  <component :is="icon" class="ui-icon" data-slot="ui-icon" :data-icon="uiIconName(name)" aria-hidden="true" focusable="false" :stroke-width="1.8" />
</template>
<style>
.ui-icon[data-slot='ui-icon'] { display:inline-block; width:1em; height:1em; min-width:1em; flex-shrink:0; vertical-align:-.15em; }
</style>
