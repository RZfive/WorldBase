<script setup lang="ts">
import { usePageInteraction } from './page-interaction'

const props = withDefaults(defineProps<{ to?: string | Element }>(), { to: 'body' })
const interactive = usePageInteraction()
</script>

<template>
  <!-- A body portal otherwise stays interactive when its owner is hidden. -->
  <Teleport v-if="interactive" :to="props.to"><slot /></Teleport>
</template>
