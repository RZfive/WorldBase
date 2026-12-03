<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LanPeerFreshness } from '../../../../shared/online-group-types.js'
import type { TrustLine } from './online-group-trust'
import { freshnessTone, trustBadges, trustHint, trustLine, trustLineText } from './online-group-trust'

const props = defineProps<{
  /** Why this device is still for the person to judge. Absent for one they know. */
  freshness?: LanPeerFreshness
  /** Of the certificate the device announced. Absent when there is none that reads. */
  safetyCode?: string
  /**
   * The member who passed this request on to whoever can decide it, by the name
   * the group lists for them. With it the line says so, and the hover says the
   * code is their word and not one this device saw on a connection of its own.
   */
  relayedBy?: string
  /** This machine's own code, which the other person compares theirs with. */
  own?: boolean
  /** The code as it was when the item arrived, not as the device is now. */
  atDelivery?: boolean
  /**
   * One line that never wraps, for a column too narrow to hold it on one:
   * “新设备 · 安全码 7F3A 91C2 05BD”. When it does not fit, the name of the code
   * gives way first, then the badge of a request passed on, then the marker;
   * the code is never what is cut.
   */
  inline?: boolean
}>()

const { t } = useI18n()

const tone = computed(() => freshnessTone(props.freshness))
const line = computed<TrustLine>(() => trustLine({
  freshness: props.freshness,
  safetyCode: props.safetyCode,
  own: props.own,
  relayedBy: props.relayedBy
}, t))
/** The badges the line carries, in their order: the marker, then “转述”. */
const badges = computed<string[]>(() => trustBadges(line.value))
/**
 * What the code is called on the line. On one line behind a badge, what fits
 * there: a badge as long as “Identity changed” leaves no room for a name, and
 * the badges have already said why a code is shown.
 */
const shownLabel = computed<string>(() => {
  if (!line.value.code) return ''
  if (props.inline && badges.value.length > 0) return t('onlineGroups.safetyCodeLabelBesideMarker')
  return line.value.label
})
/** The line as it reads whole, for the hover of one that may be cut short. */
const text = computed<string>(() => trustLineText(line.value))
const hint = computed<string>(() => {
  const key = trustHint({ own: props.own, atDelivery: props.atDelivery, relayed: Boolean(props.relayedBy) })
  return props.relayedBy ? t(key, { name: props.relayedBy }) : t(key)
})
</script>

<template>
  <span
    v-if="props.inline && (badges.length > 0 || line.code)"
    class="trust-mark inline"
    :class="tone"
    :title="`${text}\n${hint}`"
  >
    <span class="trust-mark-words">
      <span v-if="line.marker" class="trust-mark-badge">{{ line.marker }}</span>
      <span v-if="line.relayed || shownLabel" class="trust-mark-relay">
        <span v-if="line.relayed" class="trust-mark-badge relayed">{{ line.relayed }}</span>
        <span v-if="shownLabel" class="trust-mark-tail">
          <span v-if="badges.length > 0" class="trust-mark-sep" aria-hidden="true">·</span><span class="trust-mark-label">{{ shownLabel }}</span>
        </span>
      </span>
    </span>
    <code v-if="props.safetyCode" class="trust-mark-code">{{ props.safetyCode }}</code>
  </span>
  <span
    v-else-if="badges.length > 0 || line.code || line.relayedBy"
    class="trust-mark"
    :class="[tone, { own: props.own }]"
    :title="line.relayedBy ? hint : undefined"
  >
    <span v-if="line.marker" class="trust-mark-badge">{{ line.marker }}</span>
    <span v-if="props.safetyCode" class="trust-mark-code" :title="hint">
      <span class="trust-mark-label">{{ line.label }}</span>{{ ' ' }}<code>{{ props.safetyCode }}</code>
    </span>
    <span v-if="line.relayedBy" class="trust-mark-relayed">{{ line.relayedBy }}</span>
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';

/* How well a device is known: a marker for one still to be judged, and the code to compare it by. */
.trust-mark {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 7px;
  min-width: 0;
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.5;
}
.trust-mark-badge {
  flex: none;
  padding: 0 6px;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-muted-foreground text-ui-caption; corner-shape: round;
  font-weight: 650;
}
/*
 * A changed identity is a warning, not a note. That a request was passed on is
 * a note whatever it stands beside: it is how a request travels when it lands
 * on a plain member.
 */
.trust-mark.warning .trust-mark-badge:not(.relayed) {
  border-color: color-mix(in srgb, var(--app-warning) 46%, transparent);
  @apply [background:var(--app-warning-soft)] text-(--app-warning);
}
/* The code is read a digit at a time against another screen, and copied: it stays on one line and can be selected. */
.trust-mark-code {
  min-width: 0;
  @apply whitespace-nowrap;
  user-select: text;
}
.trust-mark code {
  @apply text-(--app-text-soft);
  font-family: ui-monospace, 'SF Mono', Menlo, monospace;
  @apply text-ui-section;
  letter-spacing: normal;
}
/* This machine's own code is the one to read out to someone, so it is the darkest. */
.trust-mark.own code {
  @apply text-foreground;
}
/*
 * Who passed the request on, after the code: the code is their word, and not
 * one this device saw. One run of small text on the line after, or on the
 * line below when the code fills its own; a long name, or an instance id, is
 * cut short from its end, and the hover of the line has it whole.
 */
.trust-mark-relayed {
  min-width: 0;
  overflow: hidden;
  @apply whitespace-nowrap text-ellipsis;
}
/*
 * One line, whatever the width of the column. Flex boxes share out a shortage
 * in proportion to their size, so the order of what gives way is made by what
 * stands inside what. Only the words shrink, never the code; inside the words
 * only what follows the marker; inside that the name of the code, as one run
 * of text cut short from its end, and then the badge of a request passed on;
 * the marker is cut last, and only by a column too narrow for it and the code
 * together. The room before the code is padding, so it stays.
 */
.trust-mark.inline {
  display: flex;
  flex-wrap: nowrap;
  align-items: baseline;
  gap: 0;
  overflow: hidden;
  @apply whitespace-nowrap;
}
.trust-mark.inline .trust-mark-words {
  display: flex;
  flex: 0 1 auto;
  align-items: baseline;
  min-width: 0;
  padding-right: 5px;
  overflow: hidden;
  column-gap: 5px;
}
/* What follows the marker, in one box that shrinks while the marker does not. */
.trust-mark.inline .trust-mark-relay {
  display: flex;
  flex: 0 1 auto;
  align-items: baseline;
  min-width: 0;
  overflow: hidden;
  column-gap: 5px;
}
.trust-mark.inline .trust-mark-tail {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis;
}
.trust-mark.inline .trust-mark-sep {
  margin-right: 5px;
}
/*
 * A badge never shrinks along with what comes after it: it is held at its own
 * size, and `max-width` is what cuts it, once its box is narrower than that.
 * So it gives way only once everything after it has given all it has, and then
 * from its end, with an ellipsis and not at its edge: “转述” before “新设备”,
 * as the name of the code gives way before “转述”.
 */
.trust-mark.inline .trust-mark-badge {
  flex: none;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis;
}
/* With no “安全码” after it, as in English, the marker is all that stands before the code, so it stands further off. */
.trust-mark.inline .trust-mark-words > .trust-mark-badge:last-child {
  margin-right: 3px;
}
.trust-mark.inline .trust-mark-code {
  flex: none;
}
</style>
