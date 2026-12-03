<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '../../../lib/utils'
const props = withDefaults(defineProps<{
  variant?: 'joined' | 'segmented'
  size?: 'xs' | 'sm' | 'default'
  orientation?: 'horizontal' | 'vertical'
  class?: HTMLAttributes['class']
}>(), { variant: 'joined', size: 'default' })
</script>
<template>
  <div role="group" data-slot="button-group" :data-variant="variant" :data-size="size" :data-orientation="orientation" :class="cn('ui-button-group',props.class)"><slot /></div>
</template>
<style>
.ui-button-group[data-slot='button-group'] { display:inline-flex; align-items:center; flex-shrink:0; gap:2px; padding:3px; border:0; border-radius: var(--ui-radius-control); background:var(--ui-field); isolation:isolate; }
.ui-button-group[data-orientation='vertical'] { flex-direction:column; }
.ui-button-group[data-size='sm'] { padding:4px; border-radius: var(--ui-radius-sm); }
.ui-button-group[data-slot='button-group'] > button[data-slot='button'] { display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto; width:auto; min-width:28px; max-width:none; height:30px; min-height:0; margin:0; padding:0 12px; gap:6px; border:0; border-radius: var(--ui-radius-sm); background:transparent; color:var(--ui-muted); font-size:13px; font-weight:500; line-height:20px; opacity:1; transform:none; transition:background-color 140ms,color 140ms; }
.ui-button-group[data-size='sm'] > button[data-slot='button'] { height:26px; min-width:26px; padding:0 8px; border-radius: var(--ui-radius-sm); }
.ui-button-group[data-slot='button-group'] > button[data-size^='icon'] { width:30px; padding:0; }
.ui-button-group[data-size='sm'] > button[data-size^='icon'] { width:26px; padding:0; }
.ui-button-group[data-slot='button-group'] > button[data-slot='button']:hover:not(:disabled) { background:var(--ui-field-hover); color:var(--ui-ink); }
.ui-button-group[data-slot='button-group'] > button[data-slot='button']:is(.active,[aria-pressed='true'],[aria-selected='true']) { background:var(--ui-surface); color:var(--ui-accent-ink); }
.ui-button-group[data-slot='button-group'] > button[data-slot='button']:disabled { opacity:.4; cursor:not-allowed; }
.ui-button-group[data-slot='button-group'] > button[data-slot='button']:focus-visible { outline:2px solid var(--ui-focus); outline-offset:-2px; }
.ui-button-group[data-slot='button-group'] > [data-slot='button-group-value'] { min-width:26px; padding:0 4px; color:var(--ui-ink); font-size:13px; line-height:20px; text-align:center; font-variant-numeric:tabular-nums; }
.ui-button-group[data-size='xs'] { padding:3px; gap:2px; border-radius: var(--ui-radius-sm); }
.ui-button-group[data-size='xs'] > button[data-slot='button'] { width:20px; min-width:20px; height:20px; padding:0; border-radius: var(--ui-radius-sm); }
.ui-button-group[data-size='xs'] > button[data-slot='button'] svg { width:12px; height:12px; }
@media (prefers-reduced-motion:reduce) { .ui-button-group > button { transition:none !important; } }
</style>
