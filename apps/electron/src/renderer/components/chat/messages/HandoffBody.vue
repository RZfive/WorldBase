<script setup lang="ts">
import { ref } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import UiButton from '../../ui/button/Button.vue'
import SidebarIcon from '../layout/SidebarIcon.vue'

defineOptions({ inheritAttrs: false })

const body = ref<HTMLElement>()
const expanded = ref(false)
const clipped = ref(false)

// Measure the rendered lines so short tasks stay unchanged at any chat width.
useResizeObserver(body, () => {
  const el = body.value
  if (el && !expanded.value) clipped.value = el.scrollHeight > el.clientHeight
})
</script>

<template>
  <div v-bind="$attrs" ref="body" :class="{ 'line-clamp-2': !expanded }" @focusin="expanded = clipped">
    <slot />
  </div>
  <UiButton
    v-if="clipped" type="button" variant="ghost" size="inline"
    class="handoff-toggle mt-2 gap-1 font-medium text-ui-ink hover:bg-transparent"
    :aria-expanded="expanded" @click="expanded = !expanded"
  >
    {{ $t(expanded ? 'chatUi.collapseHandoff' : 'chatUi.expandHandoff') }}
    <SidebarIcon name="chevron" :class="{ 'rotate-180': expanded }" />
  </UiButton>
</template>
