<script setup lang="ts">
defineProps<{ name: 'studio' | 'modules' }>()
</script>

<template>
  <svg
    viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85"
    stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true"
  >
    <g v-if="name === 'studio'">
      <path d="M3 21l2.5-9.8a2 2 0 0 1 1.3-1.4L13 7.5l3.5 3.5-2.3 6.2a2 2 0 0 1-1.4 1.3Z" />
      <path d="M4 20l4.8-4.8M12.7 7.2l3.5-3.5a2.4 2.4 0 0 1 3.4 0l.7.7a2.4 2.4 0 0 1 0 3.4l-3.5 3.5Z" />
      <circle cx="10.1" cy="13.9" r="1.65" fill="currentColor" stroke="none" />
    </g>
    <g v-else>
      <rect x="3.1" y="3.5" width="6.8" height="6.8" rx="1.8" />
      <rect x="3.1" y="14" width="6.8" height="6.8" rx="1.8" />
      <rect x="13.6" y="14" width="6.8" height="6.8" rx="1.8" />
      <rect width="7.2" height="7.2" rx="1.8" transform="translate(17 6.7) rotate(35) translate(-3.6 -3.6)" fill="currentColor" stroke-width="1" />
    </g>
  </svg>
</template>
