<template>
  <div class="toolbar-backdrop" aria-hidden="true">
    <span /><span /><span /><span />
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

/* Transparent blur layers affect the content behind the header, never its
   text or controls. Overlapping masks taper the blur into the message list. */
.toolbar-backdrop {
  @apply absolute pointer-events-none;
  inset: 0 0 -18px;
  z-index: 0;
}

.toolbar-backdrop > span {
  @apply absolute inset-0 bg-transparent;
  corner-shape: round;
  mask-size: 100% 100%;
  mask-repeat: no-repeat;
  mask-mode: alpha;
}

.toolbar-backdrop > span:nth-child(1) {
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 35%, transparent 75%);
  mask-image: linear-gradient(to bottom, #000 0%, #000 35%, transparent 75%);
}

.toolbar-backdrop > span:nth-child(2) {
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 35%, #000 55%, transparent 90%);
  mask-image: linear-gradient(to bottom, transparent 0%, #000 35%, #000 55%, transparent 90%);
}

.toolbar-backdrop > span:nth-child(3) {
  -webkit-backdrop-filter: blur(2px);
  backdrop-filter: blur(2px);
  -webkit-mask-image: linear-gradient(to bottom, transparent 30%, #000 60%, transparent 100%);
  mask-image: linear-gradient(to bottom, transparent 30%, #000 60%, transparent 100%);
}

.toolbar-backdrop > span:nth-child(4) {
  -webkit-backdrop-filter: blur(.5px);
  backdrop-filter: blur(.5px);
  -webkit-mask-image: linear-gradient(to bottom, transparent 55%, #000 78%, transparent 100%);
  mask-image: linear-gradient(to bottom, transparent 55%, #000 78%, transparent 100%);
}
</style>
