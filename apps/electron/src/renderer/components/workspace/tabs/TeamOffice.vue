<script setup lang="ts">
import { computed, ref } from 'vue'
import { useElementSize } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { ChevronRight } from '@lucide/vue'
import type { TeamGroup } from '../team-connections'
import UiButton from '../../ui/button/Button.vue'
import OfficeStudio from './OfficeStudio.vue'
import OfficeDesk from './OfficeDesk.vue'
import TeamWire from './TeamWire.vue'
import TeamMatrix from './TeamMatrix.vue'

const props = defineProps<{ groups: TeamGroup[]; trace: string; summary: string; status: string; overview?: boolean }>()
const emit = defineEmits<{ inspect: [id: string]; trace: [id: string]; brief: []; focus: [id: string] }>()
const { t } = useI18n()
// A floor of individual assignments shares desks. Avoid allocating a
// separate meeting room and lounge to each direct worker.
const sharedFloor = computed(() => props.overview || props.groups.filter(g => !g.workers.length).length > 1)
const hover = ref('')
const floorSpace = ref<HTMLElement>()
const { height } = useElementSize(floorSpace)
const newsCount = computed(() => Math.min(3, Math.max(0, Math.floor((height.value - 44) / 29))))
const members = computed(() => props.groups.flatMap(g => [g.lead, ...g.workers]))
const recent = computed(() => [...members.value].sort((a,b) =>
  Number(!!b.activity) - Number(!!a.activity) || b.task.updatedAt - a.task.updatedAt || b.task.seq - a.task.seq
).slice(0, 3))
const active = computed(() => members.value.find(m => m.id === hover.value) ?? members.value.find(m => m.id === props.trace)
  ?? members.value.find(m => m.state.kind === 'approval')
  ?? members.value.find(m => m.state.kind === 'issue' || m.state.kind === 'unverified')
  ?? members.value.find(m => m.state.kind === 'handoff')
  ?? recent.value[0])
</script>

<template>
  <section class="office" :class="{ overview: sharedFloor }" :aria-label="t('team.officeHeading')">
    <div class="floorplan">
      <UiButton class="office-host" variant="ghost" type="button" size="inline" :title="summary" @click="emit('brief')">
        <OfficeStudio />
        <span class="coordinator">WorldBase <span>· {{ status }}</span></span>
      </UiButton>
      <TeamMatrix v-if="sharedFloor" office :groups="groups" :trace="trace" @hover="hover = $event"
        @trace="emit('trace', $event)" @inspect="emit('inspect', $event)" @focus="emit('focus', $event)" />
      <div v-else class="office-floor" :class="{ single: groups.length === 1 }">
        <section v-for="({ lead, workers, number }, i) in groups" :key="lead.id" class="office-pod"
          :class="{ west: i % 2 === 0, solo: !workers.length }" :data-team="lead.id" :data-zone="((number ?? i+1) - 1) % 4" :aria-label="lead.task.description">
          <div class="pod-title">
            <b>{{ String(number ?? i + 1).padStart(2, '0') }}</b>
            <span :title="lead.task.description">{{ lead.task.description }}</span>
            <span class="pod-count">{{ workers.length ? t('team.lead') + ' · ' + lead.identity.name : t('team.direct') }}</span>
          </div>
          <div class="occupants" :style="{ '--columns': Math.min(workers.length + 1, 3) }">
            <div v-for="(member, j) in [lead, ...workers]" :key="member.id" class="seat"
              :class="{ supervisor: j === 0, last: j === workers.length, start: j % 3 === 0, end: j % 3 === 2 }"
              @mouseenter="hover = member.id" @mouseleave="hover = ''" @focusin="hover = member.id" @focusout="hover = ''">
              <div v-if="member.focused" class="drop-wire">
                <TeamWire :member="member" :selected="trace === member.id" @trace="emit('trace', $event)" />
              </div>
              <OfficeDesk :member="member" :lead="j === 0" :highlight="member.id === trace || member.task.parentTaskId === trace ||
                lead.id === member.id && workers.some(w => w.id === trace)" @inspect="emit('inspect', $event)" />
            </div>
          </div>
          <svg v-if="!workers.length" class="lounge" viewBox="0 0 125 92" aria-hidden="true">
            <ellipse cx="63" cy="80" rx="57" ry="7" fill="#3b2932" opacity=".14" />
            <rect x="26" y="29" width="83" height="43" rx="10" fill="#648c85" stroke="#48695f" stroke-width="2" />
            <rect x="31" y="32" width="34" height="25" rx="5" fill="#9ed0b1"/><rect x="67" y="32" width="35" height="25" rx="5" fill="#9ed0b1"/>
            <path d="M26 54h81l4 12H23Z" fill="#b0ddbd" /><rect x="21" y="47" width="12" height="24" rx="4" fill="#82b49c"/>
            <rect x="100" y="47" width="12" height="24" rx="4" fill="#82b49c"/>
            <rect x="36" y="41" width="17" height="17" rx="4" transform="rotate(11 45 49)" fill="#f9c784" stroke="#ce9357"/>
            <path d="M16 26v47M9 74h14" stroke="#705e59" stroke-width="3" stroke-linecap="round" />
            <path d="M8 10h16l6 20H2Z" fill="#ffe09b" stroke="#b78854" stroke-width="1.5"/>
            <path d="M53 68v11m38-11v11" stroke="#936540" stroke-width="4"/>
            <ellipse cx="72" cy="66" rx="28" ry="8" fill="#d99c6f"/>
            <ellipse cx="72" cy="63" rx="28" ry="8" fill="#ffdb9d"/>
            <path d="M60 61h13" stroke="#6391b4" stroke-width="6" />
            <rect x="82" y="54" width="7" height="9" rx="2" fill="#fff7eb" />
          </svg>
        </section>
      </div>
      <div ref="floorSpace" class="floor-space">
        <div v-if="newsCount" class="office-news">
          <strong>{{ t('team.lastChanges') }}</strong>
          <UiButton v-for="member in recent.slice(0, newsCount)" :key="member.id" size="row" type="button" variant="ghost"
            :title="member.title" :data-signal="member.state.kind" @click="emit('trace', member.id)">
            <b>{{ member.identity.name }} · {{ member.status }}</b>
            <span>{{ member.task.description }}<template v-if="member.activity"> · {{ member.activity }}</template></span>
            <time>{{ member.time }}</time>
            <ChevronRight />
          </UiButton>
        </div>
      </div>
    </div>
    <UiButton v-if="active" type="button" variant="ghost" size="row" class="desk-readout"
      :title="active.title" :data-signal="active.state.kind" @click="emit('trace', active.id)">
      <span><b>{{ active.path }}</b> · {{ active.executor }} · {{ active.time }}</span>
      <span v-if="active.activity">{{ active.activity }} · {{ active.task.description }}</span>
      <span v-else>{{ active.task.description }}<template v-if="active.hint"> · {{ active.hint }}</template></span>
      <ChevronRight />
    </UiButton>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.office {
  @apply flex min-h-full min-w-0 flex-col;
  --office-wall: #475475; --baseboard: #514759; --floor: #574c53; --plank: #64545a; --seam: #483f49;
  --floor-shadow: #19132150; --rug: #505571; --office-track: #d7c8bc; --desk-light: brightness(.9);
  background: var(--team-paper); color:var(--ui-ink); container: studio / inline-size;
}
.office:where(:root[data-theme=light] *) {
  --office-wall: #f4e7d4; --baseboard: #cda478; --floor: #f6dfc0; --plank: #f9e7cd; --seam: #eccfa9;
  --floor-shadow: #90653f29; --rug: #e0e8f7; --office-track: #947858; --desk-light: none;
}
.floorplan {
  position: relative; display: flex; flex-direction: column; flex: 1 0 auto; width: 100%; overflow: clip;
  background: repeating-linear-gradient(90deg, transparent 0 66px, var(--seam) 67px 68px, transparent 69px 135px) 0 0 / 136px 34px,
    repeating-linear-gradient(0deg, var(--plank) 0 15px, var(--seam) 16px 17px, var(--floor) 18px 33px, var(--seam) 33px 34px);
}
.floor-space { position:relative; flex:1; width:100%; }
.office-news { position:absolute; inset:0 0 auto; width: min(90%, 720px); margin: 0 auto; display: flex; flex-direction: column; border-radius: 11px;
    padding: 6px 10px 7px; box-shadow: 0 2px 5px var(--floor-shadow); background: color-mix(in srgb,var(--ui-surface) 92%,transparent);
    font-size: 12px; color: var(--ui-muted); }
.office-news strong { font-size: 11.5px; padding: 0 6px 3px; color: var(--ui-ink); }
.office-news button { display: grid; grid-template-columns: minmax(64px,auto) minmax(0,1fr) auto 13px; gap: 8px;
    align-items: center; font-size: 12px; line-height: 18px; height: 27px; padding: 3px 6px; border-radius: 6px; }
.office-news button b { font-weight: 550; color: var(--signal); }
.office-news button span { @apply truncate; }
.office-news button time { font-size: 11px; }
.office-news button svg { width:12px; height:12px; }
.office-news button[data-slot] { min-height:0; }
.office-host { position: relative; flex: none; width: 100%; background: transparent; display: block; }
.office-host:hover .coordinator, .office-host:focus-visible .coordinator { border-color: var(--ui-accent-ink); }
.office-host .office-studio { width: 100%; height: auto; }
@container office-space (min-width: 473px) {
  .office-host {
    height: min(23.82cqw, clamp(106px,25cqh,202px));
    background: linear-gradient(to bottom, var(--office-wall) 0 65%, var(--baseboard) 65% 72%, var(--floor-shadow) 72% 74%, transparent 74%);
  }
  .office-host .office-studio { width: 100%; height: 100%; }
}
.overview .office-host { height: clamp(77px,16cqh,136px); }
.overview .office-host .office-studio { height:100%; }
.overview .coordinator { padding-block:1px; }
.overview .office-host::after { content:''; position:absolute; bottom:-7px; height:9px; left:5px; right:50%; border:1px solid var(--office-track); border-radius:6px 0 0; border-bottom:0; border-right:0; }
.coordinator {
  position: absolute; bottom: 1px; left: 50%; transform: translateX(-50%); z-index: 1; padding: 3px 10px;
  border: 1px solid var(--team-border); border-radius: 8px; font-size: 12px; line-height: 16px; font-weight: 650;
  box-shadow: 0 2px 4px var(--floor-shadow); color: var(--ui-ink); background: var(--ui-surface);
}
.coordinator span { font-size: 11px; color: var(--ui-muted); font-weight: 500; }
.office-floor { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 13px 28px; padding: 10px 13px 12px; position: relative; }
.office-pod {
  --zone: #678de1; --padding: 8px; --rug-tone: color-mix(in srgb,var(--zone) 17%,var(--rug)); --wire-bg: var(--rug-tone);
  display: flex; flex-direction: column; position: relative; min-width: 0; padding: 6px var(--padding) 8px;
  border-radius: 14px; background: var(--rug-tone); border: 1px solid color-mix(in srgb,var(--zone) 46%,var(--rug));
  box-shadow: inset 0 0 0 3px var(--rug-tone), inset 0 0 0 4px color-mix(in srgb,var(--zone) 23%,var(--rug)), 0 2px 2px var(--floor-shadow);
}
.office-pod[data-zone="1"] { --zone: #35b58e; }
.office-pod[data-zone="2"] { --zone: #b17ad1; }
.office-pod[data-zone="3"] { --zone: #d2944d; }
.office-pod::before { position:absolute; content: ''; left: -16px; top: -17px; bottom: -2px; border-left: 2px solid var(--office-track); opacity: .77; }
.office-pod.west::before { left: auto; right: -16px; }
.office-pod:is(:last-child,:nth-last-child(2).west)::before { height:49px; }

.office-pod:not(.west)::before { display:none; }
.office-pod::after { content:''; position:absolute; top: 31px; left: -15px; width: calc(15px + var(--padding)); border-top: 2px solid var(--office-track); opacity:.77; }
.office-pod.west::after { left:auto; right:-15px; }
.pod-title { display: flex; min-width: 0; gap: 5px; padding: 0 3px 0 0; font-size: 11.5px; align-items: center; height: 20px; line-height: 17px; font-weight: 550; }
.pod-title b { font-size:10px; border-radius: 6px; color: var(--ui-ink); background: color-mix(in srgb,var(--ui-surface) 71%, transparent); padding: 0 4px; }
.pod-title span { @apply truncate; }
.pod-title .pod-count { margin-left: auto; font-size: 10.5px; flex: none; color: var(--ui-ink); font-weight: 400; opacity: .78; }
.occupants { position:relative; display: grid; grid-template-columns: repeat(var(--columns), minmax(0,1fr)); row-gap: 9px; padding-top: 5px; }
.west .occupants { direction: rtl; }
.seat { min-width: 0; position:relative; display:flex; flex-direction:column; padding-top: 17px; direction:ltr; }
.seat::before { content:''; position:absolute; inset:0 0 auto; border-top: 1.5px solid color-mix(in srgb,var(--ui-muted) 60%,transparent); }
.seat:is(.last,.end)::before { right:50%; }
.west .seat:is(.last,.end)::before { right:0; left:50%; }
.occupants:has(.end:not(.last))::before { content:''; position:absolute; top:6px; bottom:0; left:0; width:1px; background:var(--team-track); }
.west .occupants:has(.end:not(.last))::before { left:auto; right:0; }
.drop-wire { position: absolute; top: 0; left: 50%; width: 0; height: 0; transform: rotate(90deg); --wire-width: 17px; }
.drop-wire :deep(.team-wire) { right: auto; left:0; }
.drop-wire :deep(.team-wire[aria-pressed=true]) { background: transparent; }
.solo .occupants { width: 38%; }
.solo.west .occupants { align-self: flex-end; }
.solo .seat { align-items: center; }
.lounge { width: 50%; max-height: 78%; position:absolute; bottom: 10px; right: 7%; filter: var(--desk-light); }
.west .lounge { right:auto; left: 7%; }
.office-floor.single .occupants:has(.end:not(.last))::before { left:0; right:auto; }
@container studio (min-width: 473px) {
  .office-floor.single { grid-template-columns: minmax(0,1fr); padding-inline: 8%; }
  .office-floor.single .office-pod.west::before { right: calc(50% - 1px); top:-12px; height:44px; }
  .single .office-pod.west::after { display:none; }
  .single .pod-title span { max-width: 39%; }
  .single .west .occupants { direction:ltr; }
  .single .west .seat:first-child::before { left:50%; }
  .single .west .seat:is(.last,.end)::before { left:0; right:50%; }
  .single .west .seat:only-child::before { display:none; }
  .single .solo.west .occupants { align-self:center; }
  .single .solo .lounge { display:none; }
}
.desk-readout {
  @apply sticky bottom-0 z-[2] grid w-full min-w-0;
  border-radius: 0; background: var(--ui-surface); border-top: 1px solid var(--team-border);
  grid-template-columns: minmax(0,1fr) auto; gap: 1px 6px; padding: 8px 14px; font-size: 12px; line-height: 17px;
}
.desk-readout:hover { background: var(--ui-content-surface); }
.desk-readout span { @apply truncate; }
.desk-readout b { color: var(--signal); font-weight: 600; }
.desk-readout svg { grid-area: 1 / 2 / 3 / 3; }
@container office-space (min-width: 473px) and (max-height: 545px) {
  .office .office-host { height:clamp(78px,21cqh,105px); }
  .office .desk-readout { padding-block:5px; }
}
@container office-space (min-width:565px) and (max-height:879px) {
  .office.overview .office-host { height:clamp(62px,14cqh,126px); }
  .office.overview .desk-readout { padding-block:5px; font-size:11.5px; grid-template-columns:auto minmax(0,1fr) auto; }
  .office.overview .desk-readout span + span { border-left:1px solid var(--team-border); padding-left:9px; }
  .office.overview .desk-readout svg { grid-area:1 / 3; }
}
@container office-space (min-width:565px) and (max-height:485px) {
  .office.overview .desk-readout { min-height:0; padding-block:4px; }
}
@container studio (min-width: 760px) {
  .office-floor { padding-inline: 3%; gap: 16px 30px; }
  .office-pod.west::before { right:-17px; top:-18px; }
  .office-pod::after { width:calc(16px + var(--padding)); left:-16px; }
  .office-pod.west::after { left:auto; right:-16px; }
}
@container studio (max-width: 559px) {
  .office-floor { padding: 10px 7px; gap: 10px 18px; }
  .office-pod { --padding: 5px; }
  .office-pod.west::before { right: -11px; top: -12px; }
  .office-pod.west:is(:last-child,:nth-last-child(2))::before { height:44px; }
  .office-pod::after { left:-10px; width: calc(10px + var(--padding)); }
  .office-pod.west::after { left:auto; right: -10px; }
  .pod-title { gap: 4px; padding-left: 3px; }
}
@container studio (max-width: 472px) {
  .office-host .office-studio { width: 127%; margin-left:-13.5%; }
  .office-floor { display: flex; flex-direction: column; padding-left: 22px; padding-right:8px; }
  .office-floor::before { content:''; position:absolute; left:10px; top: -2px; right:50%; height:13px; border: 2px solid var(--office-track); border-right:0; border-bottom:0; border-radius: 7px 0 0; }
  .office-pod.west::before, .office-pod:not(.west)::before { display:block; right:auto; left:-13px; top:-12px; bottom:-1px; height:auto; }
  .office-pod:last-child::before { height:45px; }
  .office-pod::after, .office-pod.west::after { right:auto; left:-13px; width: calc(13px + var(--padding)); }
  .west .occupants { direction:ltr; }
  .west .seat:is(.last,.end)::before { right:50%; left:0; }
  .west .occupants:has(.end:not(.last))::before { left:0; right:auto; }
  .solo.west .occupants { align-self: flex-start; }
  .west .lounge { left:auto; right:7%; }
  .coordinator { font-size: 11px; padding: 2px 5px; bottom: -5px; }
}
@container office-space (max-width:564px) and (max-height:435px) {
  .office.overview .office-host { height:clamp(52px,19cqh,78px); background:var(--office-wall); }
  .office.overview .office-host .office-studio { width:100%; margin:0; height:100%; }
  .office.overview .coordinator { bottom:-3px; line-height:15px; padding:1px 5px; }
  .office .desk-readout { padding:4px 8px; font-size:11px; line-height:15px; }
}
</style>

