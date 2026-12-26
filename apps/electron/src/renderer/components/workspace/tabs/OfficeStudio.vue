<script setup lang="ts">
import { useId } from 'vue'
const id = useId()
const iri = (name: string) => 'url(#' + id + name + ')'
</script>

<template>
  <!-- Shared back wall. The three windows, skyline, robot and furniture are
       drawn locally. The workspace needs neither images nor network access. -->
  <svg viewBox="0 0 680 162" aria-hidden="true" class="office-studio">
    <defs>
      <linearGradient :id="id+'sky'" x2="0" y2="1">
        <stop stop-color="var(--sky-top)" /><stop offset="1" stop-color="var(--sky-low)" />
      </linearGradient>
      <linearGradient :id="id+'light'" x2="0" y2="1">
        <stop stop-color="#ffe298" stop-opacity=".6" /><stop offset="1" stop-color="#ffe9b4" stop-opacity="0" />
      </linearGradient>
      <linearGradient :id="id+'wood'" x2="0" y2="1">
        <stop stop-color="#ffe4b7" /><stop offset="1" stop-color="#efbd86" />
      </linearGradient>
      <g :id="id+'lamp'">
        <path d="M0 0v21" stroke="#66575f" stroke-width="2" />
        <path d="M-12 34 -39 89H39L12 34Z" :fill="iri('light')" />
        <rect x="-4" y="15" width="8" height="8" rx="2" fill="#524d67" />
        <circle cy="32" r="6" fill="#fff6c4" />
        <path d="M-15 33Q-13 20 0 19Q13 20 15 33Z" fill="#4c6076" stroke="#3d465e" />
        <path d="M-15 33H15" stroke="#db9d65" stroke-width="3" stroke-linecap="round" />
        <path d="M-10 29q2-5 7-6" stroke="#93adc2" stroke-width="2" stroke-linecap="round" fill="none" />
      </g>
      <g :id="id+'plant'" stroke-linejoin="round">
        <ellipse cx="0" cy="0" rx="24" ry="4" fill="var(--floor-shadow)" />
        <path d="M0-12q-5-34-18-47M1-16q-1-30 14-54M1-13q5-20 24-28M0-17q-7-17-24-23" fill="none" stroke="#36795e" stroke-width="2.5" />
        <path d="M-8-42Q-35-43-26-70Q-7-65-8-42" fill="#398574" />
        <path d="M3-43Q-7-79 18-78Q23-60 3-43" fill="#65aa7c" />
        <path d="M6-26Q11-53 32-51Q32-30 6-26" fill="#428c65" />
        <path d="M-1-23Q-33-20-34-48Q-10-45-1-23" fill="#5dac83" />
        <path d="M-4-32Q-20-49-1-65Q11-56-4-32" fill="#8dc681" />
        <path d="M1-15Q4-38 23-34Q23-15 1-15" fill="#7eba78" />
        <path d="M-16-22H16L12-3Q1 2-12-3Z" fill="#e28661" stroke="#ab6449" stroke-width="1.5" />
        <path d="M-10-19H1L0-3H-7Z" fill="#f5b085" />
        <rect x="-18" y="-25" width="36" height="7" rx="2" fill="#f6a274" stroke="#b97051" />
      </g>
      <g :id="id+'shelf'">
        <rect x="-3" y="35" width="91" height="3" rx="1.5" fill="#7e5a4d" opacity=".26" />
        <rect x="0" y="0" width="84" height="34" rx="2" fill="#c58c66" stroke="#926b59" stroke-width="1.5" />
        <rect x="4" y="3" width="76" height="26" rx="1" fill="#765549" />
        <path d="M0 2H84" stroke="#ffd19c" stroke-width="3" />
        <path d="M6 28V11H13V28" fill="#64ac9f" /><path d="M14 28V7H21V28" fill="#f8bc65" />
        <path d="M22 28V9H28V28" fill="#dc7973" /><path d="M36 28 29 10 35 8 42 26Z" fill="#98b6e7" />
        <path d="M15 12h5M23 14h4M15 23h5" stroke="#ffebcf" stroke-width="1.6" />
        <rect x="45" y="12" width="31" height="16" rx="2" fill="#f5dcb3" />
        <rect x="44" y="10" width="33" height="4" rx="1" fill="#f5c889" />
        <rect x="56" y="16" width="9" height="4" rx="1" fill="#886758" />
      </g>
    </defs>
    <rect x="0" y="0" width="680" height="115" fill="var(--office-wall)" />
    <path d="M0 0H680V7H0Z" fill="#575775" opacity=".09" />
    <path d="M0 111H680" stroke="var(--baseboard)" stroke-width="11" />
    <path d="M0 117H680" stroke="var(--floor-shadow)" stroke-width="6" />
    <rect x="165" y="13" width="350" height="77" rx="5" fill="var(--window-frame)" />
    <rect x="170" y="18" width="340" height="66" :fill="iri('sky')" />
    <circle cx="454" cy="40" r="20" fill="#ffe592" opacity=".21" />
    <circle cx="454" cy="40" r="13" fill="#fff4b9" />
    <g class="clouds" fill="white">
      <path d="M183 45q2-8 11-7q6-17 21-9q6 3 7 10q13-3 16 6Z" />
      <path d="M278 35q3-6 11-4q6-13 19-3q9 0 12 7Z" />
      <path d="M390 56q2-9 12-8q9-16 23-3q8 0 12 11Z" />
    </g>
    <g class="stars" fill="#fff6c8"><path d="m213 24 2 5 5 2-5 2-2 5-2-5-5-2 5-2Zm184 11 1 3 4 1-4 1-1 4-1-4-4-1 4-1Z"/><circle cx="269" cy="28" r="1.5"/><circle cx="492" cy="33" r="1.5"/><circle cx="411" cy="26" r="1"/></g>
    <path d="M170 64h15V50h18v11h17V54h14V41h17v24h8V53h13V50h14v21h17V55h17v7h47V41h15v17h17V47h14v15h12V54h19v10h24V48h14v15h10V55h18V84H170Z" fill="var(--skyline)" />
    <path d="M170 80V69h8V56h9v12h10V55h9v-4h9v20h15V61h11V52h4v-6h7v6h4v29h26V65h13v6h24V52h13v10h47v9h9V61h17v-7h9v17h20V58h14v13h10V60h8V44h8v16h6v13h19V55h11v29H170Z" fill="var(--sky-near)" />
    <path d="M181 60h3m-3 5h3m16 3h4m5 0h4m-3-5h3m31-5h3m3 6h3m145 5h4m7-8h3m29 7h4m20-5h4m2 5h4m25-2h4" stroke="#fff2bd" stroke-width="2" />
    <path d="M168 56H511M252 16V87M341 16V87M429 16V87" stroke="var(--window-frame)" stroke-width="4" />
    <path d="M162 86H517" stroke="var(--baseboard)" stroke-width="7" stroke-linecap="round" />
    <path d="M162 84H517" stroke="#fff2ce" stroke-width="2" stroke-linecap="round" />
    <g fill="#3f6382" opacity=".16"><path d="M169 18h50l-49 55Zm114 0h7l-40 66h-8Zm86 0h28l-40 66h-28Z"/></g>
    <use :href="'#'+id+'lamp'" x="138" /><use :href="'#'+id+'lamp'" x="540" />
    <g transform="translate(34 32)">
      <rect width="66" height="46" rx="2" fill="#a06f52" /><rect x="3" y="3" width="60" height="40" rx="1" fill="#fdf3d8"/>
      <path d="M7 7h52v32H7Z" fill="#b8dcec"/><circle cx="45" cy="16" r="6" fill="#fdd576"/>
      <path d="m7 34 15-16 13 13 8-7 16 12v3H7Z" fill="#609e92"/><path d="m7 35 9-8 15 7 8-3 20 6v2H7Z" fill="#8dc284"/>
    </g>
    <g transform="translate(607 43)">
      <circle r="21" fill="#8e654d" /><circle r="18" fill="#fff3d8" /><path d="M0-15v3m15 12h-3M0 15v-3M-15 0h3M0-8V0L9 5" stroke="#586071" stroke-width="2" stroke-linecap="round" fill="none" /><circle r="2" fill="#dd8060" />
    </g>
    <use :href="'#'+id+'shelf'" x="42" y="89" /><use :href="'#'+id+'shelf'" x="557" y="89" />
    <g transform="translate(590 87)">
      <rect x="0" y="-8" width="35" height="6" rx="1" fill="#546f98"/><rect x="-4" y="-14" width="36" height="6" rx="1" fill="#e8966e"/>
      <path d="M-2-11h30M3-5h29" stroke="#ffedc8" stroke-width="3" />
    </g>
    <use :href="'#'+id+'plant'" transform="translate(155 130) scale(.86)" />
    <use :href="'#'+id+'plant'" transform="translate(533 130) scale(-.78 .78)" />
    <use :href="'#'+id+'plant'" transform="translate(105 89) scale(.42)" />
    <ellipse cx="340" cy="148" rx="107" ry="9" fill="var(--floor-shadow)" />
    <!-- Coordinator's station -->
    <g stroke-linejoin="round" stroke-linecap="round">
      <rect x="308" y="61" width="64" height="61" rx="15" fill="#576293" stroke="#37446b" stroke-width="2" />
      <rect x="312" y="65" width="56" height="46" rx="12" fill="#808ac1" />
      <path d="M340 53V40" stroke="#46547a" stroke-width="3" /><circle cx="340" cy="39" r="5" fill="#ffd369" stroke="#4b5783" stroke-width="2" />
      <rect x="305" y="63" width="70" height="18" rx="6" fill="#737fc4" stroke="#364570" stroke-width="2.5" />
      <rect x="312" y="50" width="56" height="43" rx="15" fill="#ebeeff" stroke="#3f4d7c" stroke-width="2.5" />
      <rect x="318" y="57" width="44" height="28" rx="10" fill="#213856" />
      <path d="M331 67v6m18-6v6" stroke="#88edec" stroke-width="4" />
      <path d="M337 76q3 3 6 0" stroke="#88edec" fill="none" stroke-width="1.8" />
      <rect x="322" y="92" width="36" height="20" rx="8" fill="#dde5fa" stroke="#404f7b" stroke-width="2" />
      <path d="M252 112H428V149H410V124H270V149H252Z" fill="#916143" stroke="#835337" stroke-width="1.5" />
      <path d="M255 100H425L439 117H241Z" :fill="iri('wood')" stroke="#b27a58" stroke-width="1.5" />
      <rect x="241" y="116" width="198" height="9" rx="3" fill="#ce8956" stroke="#9d6844" stroke-width="1.5" />
      <path d="M245 118H435" stroke="#ffdaa0" stroke-width="2" />
      <path d="M276 104v6m-11 1h22" stroke="#516074" stroke-width="3" />
      <rect x="253" y="75" width="50" height="31" rx="3" fill="#3e5269" stroke="#334255" stroke-width="1.6" />
      <path d="M261 84h19m-19 5h32m-32 5h12" stroke="#7bd7cb" stroke-width="2" />
      <path d="M286 84h8m-13 10h6" stroke="#f1bf80" stroke-width="2" />
      <path d="M321 104h38l4 8h-46Z" fill="#f6f6ee" stroke="#62708a" />
      <path d="M325 107h30m-24 2.5h17" stroke="#99a7bb" stroke-width="2" />
      <ellipse cx="317" cy="104" rx="7" ry="5" fill="#fafbff" stroke="#5c6796" />
      <ellipse cx="364" cy="104" rx="7" ry="5" fill="#fafbff" stroke="#5c6796" />
      <path d="M390 97h5q7 6-4 9" fill="none" stroke="#f0f4ed" stroke-width="3" />
      <rect x="379" y="94" width="13" height="15" rx="3" fill="#fef4df" stroke="#a67a58" />
      <ellipse cx="385.5" cy="95" rx="5.5" ry="2" fill="#80523c" />
    </g>
    <use :href="'#'+id+'plant'" transform="translate(412 110) scale(.36)" />
  </svg>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.office-studio { @apply block h-auto w-full; --sky-top: #364575; --sky-low: #c58099; --skyline: #676c98; --sky-near: #505786; --window-frame: #797995; }
.clouds { opacity: .18; }
.office-studio:where(:root[data-theme=light] *) { --sky-top: #8dccf4; --sky-low: #e8f6fa; --skyline: #accedd; --sky-near: #80b2c5; --window-frame: #fff8eb; }
.office-studio:where(:root[data-theme=light] *) .stars { display: none; }
.office-studio:where(:root[data-theme=light] *) .clouds { opacity: .88; }
</style>

