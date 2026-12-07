<script setup lang="ts">
import { workbenchPlugins } from './registry'

const props = defineProps<{ pluginId: string }>()
const view = workbenchPlugins.get(props.pluginId)?.renderer
view?.provideHost?.()
</script>

<template>
  <component :is="view.component" v-if="view" />
</template>
