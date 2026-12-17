<script setup lang="ts">
import { onActivated, onDeactivated, ref } from 'vue'
import { providePageInteraction } from '../components/ui/page-interaction'
import { workbenchPlugins } from './registry'

const props = defineProps<{ pluginId: string }>()
const view = workbenchPlugins.get(props.pluginId)?.renderer
const active = ref(true)
providePageInteraction(active)
onActivated(() => { active.value = true })
onDeactivated(() => { active.value = false })
view?.provideHost?.()
</script>

<template>
  <component :is="view.component" v-if="view">
    <template v-for="(_, name) in $slots" #[name]="slotProps">
      <slot :name="name" v-bind="slotProps || {}" />
    </template>
  </component>
</template>
