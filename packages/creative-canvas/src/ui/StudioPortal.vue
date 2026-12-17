<script setup lang="ts">
import { inject, ref } from 'vue'
import { studioPageActiveKey } from '../host-ui'

const active = inject(studioPageActiveKey, () => ref(true), true)
</script>

<template>
  <Teleport v-if="active" to="body">
    <slot />
  </Teleport>
</template>
