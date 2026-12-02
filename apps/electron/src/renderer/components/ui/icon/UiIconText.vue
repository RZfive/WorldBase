<script setup lang="ts">
import { computed } from 'vue'
import UiIcon from './UiIcon.vue'
import { uiTextParts } from '../../../lib/ui-icons'
const props = defineProps<{ text?: string | null }>()
const parts = computed(() => uiTextParts(props.text || ''))
</script>
<template>
  <span class="ui-icon-text" data-slot="icon-text"><template v-for="(part,index) in parts" :key="index"><UiIcon v-if="part.icon" :name="part.icon" /><template v-else>{{ part.text }}</template></template></span>
</template>
<style>
.ui-icon-text {vertical-align:baseline;}
.ui-icon-text > .ui-icon + .ui-icon {margin-inline-start:.3em;}
</style>
