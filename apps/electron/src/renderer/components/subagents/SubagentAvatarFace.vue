<script setup lang="ts">
defineProps<{ avatar: string }>()
</script>

<template>
  <svg class="subagent-avatar-face" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <g v-if="avatar === 'fox'">
      <path d="M5 9 4.6 3.2 9.4 6.2Z" fill="#e07a3c" />
      <path d="M19 9 19.4 3.2 14.6 6.2Z" fill="#e07a3c" />
      <path d="M6.1 6.4 5.9 4.1 7.9 5.6Z" fill="#f8d7bd" />
      <path d="M17.9 6.4 18.1 4.1 16.1 5.6Z" fill="#f8d7bd" />
      <ellipse cx="12" cy="13.2" rx="7.4" ry="7" fill="#f0904e" />
      <ellipse cx="12" cy="16" rx="4.6" ry="3.2" fill="#fff3e4" />
      <circle cx="8.9" cy="12.4" r="1.05" fill="#3d2a20" />
      <circle cx="15.1" cy="12.4" r="1.05" fill="#3d2a20" />
      <ellipse cx="12" cy="15" rx="1.2" ry=".8" fill="#3d2a20" />
    </g>

    <g v-else-if="avatar === 'cat'">
      <path d="M5.4 9 5 3.6 9.6 6.2Z" fill="#f0b56b" />
      <path d="M18.6 9 19 3.6 14.4 6.2Z" fill="#f0b56b" />
      <path d="M6.4 7 6.3 5.1 8.2 6.2Z" fill="#f5a7b8" />
      <path d="M17.6 7 17.7 5.1 15.8 6.2Z" fill="#f5a7b8" />
      <ellipse cx="12" cy="13.4" rx="7.4" ry="6.9" fill="#f4c37e" />
      <ellipse cx="12" cy="15.6" rx="3.8" ry="2.5" fill="#fff4e3" />
      <circle cx="8.9" cy="12.6" r="1.05" fill="#3d2c22" />
      <circle cx="15.1" cy="12.6" r="1.05" fill="#3d2c22" />
      <path d="M11.2 15h1.6l-.8.9Z" fill="#e58b9c" />
      <path d="M5.8 14.6l2 .5m-2.1 1.4 2-.2m10.5-1.7-2 .5m2.1 1.4-2-.2" stroke="#a87646" stroke-width=".5" stroke-linecap="round" fill="none" />
    </g>

    <g v-else-if="avatar === 'bunny'">
      <ellipse cx="8.6" cy="5" rx="1.9" ry="4.2" transform="rotate(-8 8.6 5)" fill="#f5edf0" />
      <ellipse cx="15.4" cy="5" rx="1.9" ry="4.2" transform="rotate(8 15.4 5)" fill="#f5edf0" />
      <ellipse cx="8.7" cy="5.1" rx=".9" ry="2.5" transform="rotate(-8 8.7 5.1)" fill="#f2b3c4" />
      <ellipse cx="15.3" cy="5.1" rx=".9" ry="2.5" transform="rotate(8 15.3 5.1)" fill="#f2b3c4" />
      <ellipse cx="12" cy="14" rx="7.1" ry="6.6" fill="#f7eff2" />
      <circle cx="9" cy="13" r="1.05" fill="#463333" />
      <circle cx="15" cy="13" r="1.05" fill="#463333" />
      <path d="M11.3 15.3h1.4l-.7.9Z" fill="#e99aae" />
      <path d="M9.8 16.4c.5 1 1.4 1 2.2.3.8.7 1.7.7 2.2-.3" stroke="#b88690" stroke-width=".55" fill="none" stroke-linecap="round" />
      <ellipse cx="7.6" cy="15.2" rx="1.3" ry=".8" fill="#f6c6d2" opacity=".7" />
      <ellipse cx="16.4" cy="15.2" rx="1.3" ry=".8" fill="#f6c6d2" opacity=".7" />
    </g>

    <g v-else-if="avatar === 'panda'">
      <circle cx="5.6" cy="6.4" r="2.7" fill="#34353f" />
      <circle cx="18.4" cy="6.4" r="2.7" fill="#34353f" />
      <ellipse cx="12" cy="13.4" rx="7.5" ry="7.1" fill="#f8f8f4" />
      <ellipse cx="8.7" cy="12.7" rx="2.1" ry="2.5" transform="rotate(-20 8.7 12.7)" fill="#34353f" />
      <ellipse cx="15.3" cy="12.7" rx="2.1" ry="2.5" transform="rotate(20 15.3 12.7)" fill="#34353f" />
      <circle cx="8.9" cy="12.7" r=".75" fill="#fff" />
      <circle cx="15.1" cy="12.7" r=".75" fill="#fff" />
      <circle cx="9" cy="12.8" r=".4" fill="#34353f" />
      <circle cx="15" cy="12.8" r=".4" fill="#34353f" />
      <ellipse cx="12" cy="15.4" rx="1.3" ry=".9" fill="#34353f" />
      <path d="M10.4 17.2c.6.9 1.2.9 1.6.2.4.7 1 .7 1.6-.2" stroke="#34353f" stroke-width=".55" fill="none" stroke-linecap="round" />
    </g>

    <g v-else-if="avatar === 'koala'">
      <circle cx="4.9" cy="9.5" r="3.2" fill="#93a7b9" />
      <circle cx="19.1" cy="9.5" r="3.2" fill="#93a7b9" />
      <circle cx="5" cy="9.6" r="1.7" fill="#dce5ec" />
      <circle cx="19" cy="9.6" r="1.7" fill="#dce5ec" />
      <ellipse cx="12" cy="13.6" rx="7.1" ry="6.9" fill="#a8b9c9" />
      <circle cx="9" cy="12.3" r="1" fill="#3b4653" />
      <circle cx="15" cy="12.3" r="1" fill="#3b4653" />
      <ellipse cx="12" cy="15.4" rx="2.2" ry="2.9" fill="#47525f" />
      <path d="M12 17.8v.8" stroke="#47525f" stroke-width=".6" stroke-linecap="round" />
    </g>

    <g v-else-if="avatar === 'tiger'">
      <circle cx="5.7" cy="7.2" r="2.5" fill="#e99537" />
      <circle cx="18.3" cy="7.2" r="2.5" fill="#e99537" />
      <circle cx="5.9" cy="7.4" r="1.2" fill="#f7d5a8" />
      <circle cx="18.1" cy="7.4" r="1.2" fill="#f7d5a8" />
      <ellipse cx="12" cy="13.5" rx="7.4" ry="7" fill="#f1a542" />
      <path d="M10.7 7.2v2.1M12 6.7v2.3M13.3 7.2v2.1" stroke="#4b3321" stroke-width=".8" stroke-linecap="round" />
      <path d="M5.3 12.5h1.7M5.2 14.4l1.7.5M18.7 12.5h-1.7M18.8 14.4l-1.7.5" stroke="#4b3321" stroke-width=".8" stroke-linecap="round" />
      <ellipse cx="12" cy="15.8" rx="3.9" ry="2.6" fill="#fff1dd" />
      <circle cx="9" cy="12.7" r="1" fill="#3b2a1e" />
      <circle cx="15" cy="12.7" r="1" fill="#3b2a1e" />
      <path d="M11.2 15.2h1.6l-.8.8Z" fill="#c96f5b" />
    </g>

    <g v-else-if="avatar === 'lion'">
      <circle cx="12" cy="12.8" r="9.2" fill="#b97742" />
      <circle cx="12" cy="13.2" r="6.6" fill="#f2c35d" />
      <circle cx="5.6" cy="9.8" r="1.8" fill="#d99c3f" />
      <circle cx="18.4" cy="9.8" r="1.8" fill="#d99c3f" />
      <ellipse cx="12" cy="15.5" rx="3.6" ry="2.4" fill="#fff0d3" />
      <circle cx="9.2" cy="12.6" r="1" fill="#40301f" />
      <circle cx="14.8" cy="12.6" r="1" fill="#40301f" />
      <path d="M11.2 15h1.6l-.8.8Z" fill="#8a5a3b" />
    </g>

    <g v-else-if="avatar === 'frog'">
      <circle cx="8" cy="8" r="2.9" fill="#7bc47b" />
      <circle cx="16" cy="8" r="2.9" fill="#7bc47b" />
      <ellipse cx="12" cy="14" rx="8" ry="6.5" fill="#8bd18a" />
      <circle cx="8" cy="8" r="1.7" fill="#fff" />
      <circle cx="16" cy="8" r="1.7" fill="#fff" />
      <circle cx="8" cy="8.2" r=".85" fill="#2f4232" />
      <circle cx="16" cy="8.2" r=".85" fill="#2f4232" />
      <path d="M8.7 15.2c1.7 1.9 4.9 1.9 6.6 0" stroke="#3c6b47" stroke-width=".75" fill="none" stroke-linecap="round" />
      <circle cx="6.7" cy="14.2" r="1.1" fill="#f2a6a0" opacity=".65" />
      <circle cx="17.3" cy="14.2" r="1.1" fill="#f2a6a0" opacity=".65" />
    </g>

    <g v-else-if="avatar === 'monkey'">
      <circle cx="4.5" cy="12.5" r="2.8" fill="#a97a58" />
      <circle cx="19.5" cy="12.5" r="2.8" fill="#a97a58" />
      <circle cx="4.5" cy="12.5" r="1.4" fill="#e9c6a4" />
      <circle cx="19.5" cy="12.5" r="1.4" fill="#e9c6a4" />
      <ellipse cx="12" cy="13.4" rx="7.1" ry="6.8" fill="#b5845f" />
      <ellipse cx="12" cy="14.5" rx="5.3" ry="4.9" fill="#f0d0ae" />
      <circle cx="9.4" cy="12.9" r="1" fill="#3d2c20" />
      <circle cx="14.6" cy="12.9" r="1" fill="#3d2c20" />
      <path d="M10.6 16.5c.9.6 1.9.6 2.8 0" stroke="#7a563e" stroke-width=".55" fill="none" stroke-linecap="round" />
      <circle cx="11.5" cy="15" r=".35" fill="#7a563e" />
      <circle cx="12.5" cy="15" r=".35" fill="#7a563e" />
    </g>

    <g v-else-if="avatar === 'penguin'">
      <ellipse cx="12" cy="13.2" rx="7.3" ry="7.4" fill="#3d4b66" />
      <ellipse cx="12" cy="14.5" rx="5.7" ry="5.6" fill="#f8f6ef" />
      <circle cx="9.3" cy="12.3" r="1.05" fill="#27303f" />
      <circle cx="14.7" cy="12.3" r="1.05" fill="#27303f" />
      <path d="M10.8 14.4h2.4l-1.2 1.5Z" fill="#f2a33c" />
      <ellipse cx="8.8" cy="15.5" rx="1.1" ry=".7" fill="#f6b4b4" opacity=".65" />
      <ellipse cx="15.2" cy="15.5" rx="1.1" ry=".7" fill="#f6b4b4" opacity=".65" />
    </g>

    <g v-else-if="avatar === 'chick'">
      <path d="M10.4 5.2c.2-1.4 1.2-2 2.4-1.9-.6.5-.7 1-.5 1.6" fill="#f3c94d" />
      <path d="M12.6 4.2c1.1-.8 2-.2 2.3.7-.8-.1-1.3.2-1.7.7" fill="#f3c94d" />
      <circle cx="12" cy="13" r="7.5" fill="#f8d85e" />
      <circle cx="9.2" cy="11.7" r="1.05" fill="#3c311c" />
      <circle cx="14.8" cy="11.7" r="1.05" fill="#3c311c" />
      <path d="M10.9 13.5h2.2L12 15.2Z" fill="#ee9d3c" />
      <ellipse cx="7.8" cy="14.7" rx="1.3" ry=".8" fill="#f1a68f" opacity=".65" />
      <ellipse cx="16.2" cy="14.7" rx="1.3" ry=".8" fill="#f1a68f" opacity=".65" />
    </g>

    <g v-else-if="avatar === 'owl'">
      <path d="M5.2 7.4 5 3.4l3.3 2.2Z" fill="#a57d5d" />
      <path d="M18.8 7.4 19 3.4l-3.3 2.2Z" fill="#a57d5d" />
      <ellipse cx="12" cy="13.4" rx="7.3" ry="7.2" fill="#b9906c" />
      <circle cx="8.7" cy="12.2" r="2.9" fill="#f8f1de" />
      <circle cx="15.3" cy="12.2" r="2.9" fill="#f8f1de" />
      <circle cx="8.7" cy="12.2" r="1.25" fill="#43301f" />
      <circle cx="15.3" cy="12.2" r="1.25" fill="#43301f" />
      <path d="M10.7 14.3h2.6l-1.3 1.8Z" fill="#eba94c" />
      <path d="M8.6 16.4c1.9 1.5 4.9 1.5 6.8 0" stroke="#7d5b42" stroke-width=".7" fill="none" stroke-linecap="round" />
    </g>

    <g v-else-if="avatar === 'octopus'">
      <ellipse cx="12" cy="12.4" rx="7.2" ry="7" fill="#cc8cde" />
      <circle cx="5.3" cy="17.8" r="2" fill="#cc8cde" />
      <circle cx="8.8" cy="19.5" r="2.1" fill="#cc8cde" />
      <circle cx="12" cy="20.1" r="2.1" fill="#cc8cde" />
      <circle cx="15.2" cy="19.5" r="2.1" fill="#cc8cde" />
      <circle cx="18.7" cy="17.8" r="2" fill="#cc8cde" />
      <circle cx="9.1" cy="12.3" r="1.35" fill="#fff" />
      <circle cx="14.9" cy="12.3" r="1.35" fill="#fff" />
      <circle cx="9.1" cy="12.5" r=".7" fill="#3d2c4d" />
      <circle cx="14.9" cy="12.5" r=".7" fill="#3d2c4d" />
      <path d="M10.6 15.5c.9.7 1.9.7 2.8 0" stroke="#6e4a7c" stroke-width=".55" fill="none" stroke-linecap="round" />
      <circle cx="6.7" cy="14.3" r="1" fill="#f1b7e0" opacity=".6" />
      <circle cx="17.3" cy="14.3" r="1" fill="#f1b7e0" opacity=".6" />
    </g>

    <g v-else-if="avatar === 'unicorn'">
      <path d="M12 1.8 10.6 6.7h2.8Z" fill="#f3c55b" />
      <path d="M11.1 2.9 11 5.8" stroke="#fff2c2" stroke-width=".5" />
      <path d="M5.4 9.5C4.4 6.8 5.8 4.4 8.4 3.3c.4 1.5 1.6 2.4 3 2.7" fill="#f0a6c9" />
      <path d="M18.6 9.5c1-2.7-.4-5.1-3-6.2-.4 1.5-1.6 2.4-3 2.7" fill="#b3a0e8" />
      <path d="M5.2 9 4.4 5.2l3 1.4Z" fill="#f4f0fa" />
      <path d="M18.8 9 19.6 5.2l-3 1.4Z" fill="#f4f0fa" />
      <ellipse cx="12" cy="13.5" rx="7" ry="6.8" fill="#f8f5fc" />
      <circle cx="9" cy="12.8" r="1.1" fill="#40344e" />
      <circle cx="15" cy="12.8" r="1.1" fill="#40344e" />
      <path d="M8 11.4l-1-.7M16 11.4l1-.7" stroke="#40344e" stroke-width=".5" stroke-linecap="round" />
      <ellipse cx="12" cy="15.9" rx="3.4" ry="2.3" fill="#fbe9f1" />
      <circle cx="10.8" cy="15.6" r=".45" fill="#d59ab4" />
      <circle cx="13.2" cy="15.6" r=".45" fill="#d59ab4" />
      <ellipse cx="7.7" cy="14.8" rx="1.2" ry=".7" fill="#f5a9c4" opacity=".65" />
      <ellipse cx="16.3" cy="14.8" rx="1.2" ry=".7" fill="#f5a9c4" opacity=".65" />
    </g>

    <g v-else-if="avatar === 'bee'">
      <ellipse cx="6.5" cy="7.2" rx="3.6" ry="2.3" transform="rotate(-28 6.5 7.2)" fill="#dff0fa" opacity=".85" />
      <ellipse cx="17.5" cy="7.2" rx="3.6" ry="2.3" transform="rotate(28 17.5 7.2)" fill="#dff0fa" opacity=".85" />
      <path d="M9.6 5.4c-.4-1.4.1-2.4 1-3M14.4 5.4c.4-1.4-.1-2.4-1-3" stroke="#4a3b22" stroke-width=".7" fill="none" stroke-linecap="round" />
      <circle cx="9.6" cy="2.2" r=".8" fill="#4a3b22" />
      <circle cx="14.4" cy="2.2" r=".8" fill="#4a3b22" />
      <ellipse cx="12" cy="13.6" rx="7" ry="7.3" fill="#f7d55c" />
      <path d="M5.6 11.2c1.3-1.3 2.5-1.3 3.4-.5M18.4 11.2c-1.3-1.3-2.5-1.3-3.4-.5M5.9 16.5c1.3.9 2.6.8 3.4-.3M18.1 16.5c-1.3.9-2.6.8-3.4-.3" stroke="#493b22" stroke-width="1.2" stroke-linecap="round" fill="none" />
      <circle cx="9.2" cy="12.6" r="1.05" fill="#3c311c" />
      <circle cx="14.8" cy="12.6" r="1.05" fill="#3c311c" />
      <path d="M10.8 15.2c.8.7 1.6.7 2.4 0" stroke="#6b5326" stroke-width=".55" fill="none" stroke-linecap="round" />
    </g>

    <g v-else-if="avatar === 'turtle'">
      <path d="M3.8 12.2c0-4.6 3.5-7.7 8.2-7.7s8.2 3.1 8.2 7.7c0 1.2-.7 1.9-1.8 1.9H5.6c-1.1 0-1.8-.7-1.8-1.9Z" fill="#5fa56d" />
      <path d="M8 6.6c.4 2.2 1.7 3.7 4 4.4 2.3-.7 3.6-2.2 4-4.4M12 11v3.8M7.2 10.9h9.6" stroke="#a9d7a3" stroke-width=".65" fill="none" stroke-linecap="round" />
      <ellipse cx="12" cy="16" rx="6.2" ry="4.9" fill="#9bd493" />
      <circle cx="9.4" cy="15.1" r="1.05" fill="#31452f" />
      <circle cx="14.6" cy="15.1" r="1.05" fill="#31452f" />
      <path d="M10.4 17.4c1 .7 2.2.7 3.2 0" stroke="#4b784c" stroke-width=".6" fill="none" stroke-linecap="round" />
      <circle cx="7.8" cy="17.1" r="1" fill="#f1b29f" opacity=".55" />
      <circle cx="16.2" cy="17.1" r="1" fill="#f1b29f" opacity=".55" />
    </g>

    <g v-else-if="avatar === 'whale'">
      <path d="M12 3.4c.8-1.2 2.2-1.3 3-.5-.8.3-1.2.8-1.3 1.6M9.8 3.8c-.2-1 .2-1.8 1-2.2" stroke="#8cc7f2" stroke-width=".7" fill="none" stroke-linecap="round" />
      <path d="M5.2 15.5C4.8 9.9 8 5.6 12.4 5.6c4.2 0 7 3.8 6.8 8.8-.2 4-3.2 6.1-7.2 6.1-3.8 0-6.6-1.6-6.8-5Z" fill="#6faee0" />
      <ellipse cx="12" cy="16.8" rx="5.4" ry="3.4" fill="#e9f4fc" />
      <circle cx="9.2" cy="12.6" r="1.05" fill="#2d4259" />
      <circle cx="14.4" cy="12.6" r="1.05" fill="#2d4259" />
      <path d="M11 14.4c1.8 1.2 3.6 1.2 5.2 0" stroke="#4e7aa0" stroke-width=".6" fill="none" stroke-linecap="round" />
      <circle cx="7.9" cy="14.4" r="1.1" fill="#f3b5c1" opacity=".6" />
      <circle cx="16.1" cy="14.4" r="1.1" fill="#f3b5c1" opacity=".6" />
    </g>

    <g v-else-if="avatar === 'dolphin'">
      <path d="M7.8 6.2c.7-2 2.4-2.7 3.8-2.2-.6.8-.6 1.7-.1 2.7" fill="#82b5de" />
      <ellipse cx="12" cy="13.2" rx="7" ry="6.8" fill="#82b5de" />
      <path d="M8.3 17.5c1.2 2.2 3.4 2.6 5.3 1.8 1.4-.6 2.4-1.7 2.8-3.2-2.3 1.1-5.5 1.1-8.1 1.4Z" fill="#eaf4fb" />
      <circle cx="9.1" cy="12.1" r="1.05" fill="#2c435c" />
      <circle cx="15.1" cy="12.1" r="1.05" fill="#2c435c" />
      <path d="M10.5 15.1c1.4.9 3 .9 4.4 0" stroke="#4d7a9f" stroke-width=".6" fill="none" stroke-linecap="round" />
      <ellipse cx="12" cy="16" rx="2.2" ry="1.5" fill="#b9dbf2" opacity=".8" />
    </g>

    <g v-else-if="avatar === 'butterfly'">
      <path d="M12 12C9.7 7.8 6.2 5.3 4 6.8c-1.6 1.1-1.1 4.2 1.1 6.2-1.9 1.5-2 4.3-.5 5.5 1.8 1.4 4.8-.2 7.4-3.8Z" fill="#e9a3cc" />
      <path d="M12 12c2.3-4.2 5.8-6.7 8-5.2 1.6 1.1 1.1 4.2-1.1 6.2 1.9 1.5 2 4.3.5 5.5-1.8 1.4-4.8-.2-7.4-3.8Z" fill="#e9a3cc" />
      <path d="M7.2 8.9c1 .6 1.8 1.7 2.4 3M16.8 8.9c-1 .6-1.8 1.7-2.4 3M7.2 15.8c1.2-.2 2.4-1 3.3-2.3M16.8 15.8c-1.2-.2-2.4-1-3.3-2.3" stroke="#f7d4ec" stroke-width=".8" stroke-linecap="round" fill="none" />
      <path d="M9.8 7.2C9.4 5.8 9.7 4.7 10.5 4M14.2 7.2c.4-1.4.1-2.5-.7-3.2" stroke="#6d587c" stroke-width=".6" fill="none" stroke-linecap="round" />
      <ellipse cx="12" cy="14.8" rx="1.5" ry="4.3" fill="#6f587f" />
      <circle cx="12" cy="11.4" r="2.4" fill="#7d6391" />
      <circle cx="11.1" cy="11.2" r=".5" fill="#fff" />
      <circle cx="12.9" cy="11.2" r=".5" fill="#fff" />
    </g>

    <g v-else-if="avatar === 'hedgehog'">
      <path d="M12 3.4l1.5 2.1 2.5-.8.5 2.5 2.5 1-.8 2.4 1.7 2-1.7 2 .8 2.4-2.5 1-.5 2.5-2.5-.8-1.5 2.1-1.5-2.1-2.5.8-.5-2.5-2.5-1 .8-2.4-1.7-2 1.7-2-.8-2.4 2.5-1 .5-2.5 2.5.8Z" fill="#9b6f53" />
      <ellipse cx="12" cy="15" rx="5.6" ry="5.2" fill="#f0cda6" />
      <circle cx="9.6" cy="14" r="1" fill="#3b2a1f" />
      <circle cx="14.4" cy="14" r="1" fill="#3b2a1f" />
      <ellipse cx="12" cy="16.6" rx="1.35" ry=".95" fill="#5c4333" />
      <ellipse cx="8.3" cy="16.4" rx="1" ry=".7" fill="#f1a9a0" opacity=".55" />
      <ellipse cx="15.7" cy="16.4" rx="1" ry=".7" fill="#f1a9a0" opacity=".55" />
    </g>

    <g v-else-if="avatar === 'otter'">
      <circle cx="5.4" cy="8.4" r="2" fill="#9a7055" />
      <circle cx="18.6" cy="8.4" r="2" fill="#9a7055" />
      <circle cx="5.6" cy="8.6" r=".9" fill="#e0b898" />
      <circle cx="18.4" cy="8.6" r=".9" fill="#e0b898" />
      <ellipse cx="12" cy="13.4" rx="7.1" ry="6.9" fill="#aa7d60" />
      <ellipse cx="12" cy="15.8" rx="4.5" ry="3.2" fill="#f3dfc9" />
      <circle cx="9" cy="12.5" r="1.05" fill="#3a2a20" />
      <circle cx="15" cy="12.5" r="1.05" fill="#3a2a20" />
      <ellipse cx="12" cy="14.7" rx="1.3" ry=".9" fill="#4a3528" />
      <path d="M12 15.6v.7m0 0c-.5.6-1.2.6-1.7.1m1.7-.1c.5.6 1.2.6 1.7.1" stroke="#7a5d49" stroke-width=".55" fill="none" stroke-linecap="round" />
      <path d="M6.1 14.2l1.6.3M6.2 15.6l1.5-.1M17.9 14.2l-1.6.3M17.8 15.6l-1.5-.1" stroke="#d7b598" stroke-width=".45" stroke-linecap="round" />
    </g>

    <g v-else-if="avatar === 'cow'">
      <path d="M5.6 6.9C4.4 6.2 4.5 4.6 5.9 4.5c1.3-.1 1.8 1 1.4 2.1" fill="#e8d6b4" />
      <path d="M18.4 6.9c1.2-.7 1.1-2.3-.3-2.4-1.3-.1-1.8 1-1.4 2.1" fill="#e8d6b4" />
      <ellipse cx="4.6" cy="10.9" rx="1.9" ry="1.2" fill="#3b3b41" />
      <ellipse cx="19.4" cy="10.9" rx="1.9" ry="1.2" fill="#3b3b41" />
      <ellipse cx="12" cy="13.3" rx="7.3" ry="7" fill="#f7f5ef" />
      <path d="M7 9.2c1.5-1.1 3.2-.8 4 .3.5.8-.1 1.7-1.2 2-1.3.3-2.7-.2-3.2-.9-.3-.5-.1-1 .4-1.4Z" fill="#42424a" />
      <ellipse cx="12" cy="16.1" rx="4.2" ry="2.6" fill="#f4b6c1" />
      <circle cx="10.4" cy="16.2" r=".55" fill="#c97c8d" />
      <circle cx="13.6" cy="16.2" r=".55" fill="#c97c8d" />
      <circle cx="9.2" cy="12.9" r="1" fill="#303037" />
      <circle cx="14.8" cy="12.9" r="1" fill="#303037" />
    </g>

    <g v-else-if="avatar === 'pig'">
      <path d="M5.4 9.4 4.7 4.8l4.3 2Z" fill="#eb96a8" />
      <path d="M18.6 9.4 19.3 4.8l-4.3 2Z" fill="#eb96a8" />
      <ellipse cx="12" cy="13.4" rx="7.3" ry="7" fill="#f5b3c2" />
      <circle cx="9" cy="12.2" r="1.05" fill="#3d2b2f" />
      <circle cx="15" cy="12.2" r="1.05" fill="#3d2b2f" />
      <ellipse cx="12" cy="15.5" rx="3.7" ry="2.5" fill="#ee93a9" />
      <ellipse cx="10.6" cy="15.5" rx=".6" ry=".9" fill="#b85f78" />
      <ellipse cx="13.4" cy="15.5" rx=".6" ry=".9" fill="#b85f78" />
      <ellipse cx="7.7" cy="14.6" rx="1.2" ry=".7" fill="#ee8da4" opacity=".6" />
      <ellipse cx="16.3" cy="14.6" rx="1.2" ry=".7" fill="#ee8da4" opacity=".6" />
    </g>

    <g v-else-if="avatar === 'hamster'">
      <circle cx="6.2" cy="7.3" r="2.3" fill="#dba760" />
      <circle cx="17.8" cy="7.3" r="2.3" fill="#dba760" />
      <circle cx="6.4" cy="7.5" r="1.1" fill="#f3c9a3" />
      <circle cx="17.6" cy="7.5" r="1.1" fill="#f3c9a3" />
      <ellipse cx="12" cy="13.5" rx="7.1" ry="6.9" fill="#e9bf80" />
      <ellipse cx="7.5" cy="16.1" rx="3.1" ry="2.9" fill="#fff4e2" />
      <ellipse cx="16.5" cy="16.1" rx="3.1" ry="2.9" fill="#fff4e2" />
      <circle cx="9" cy="12.5" r="1.05" fill="#3c2c1f" />
      <circle cx="15" cy="12.5" r="1.05" fill="#3c2c1f" />
      <ellipse cx="12" cy="14.5" rx="1.2" ry=".85" fill="#d98f9e" />
      <path d="M12 15.3v.6m0 0c-.5.6-1.1.6-1.6.1m1.6-.1c.5.6 1.1.6 1.6.1" stroke="#966b42" stroke-width=".55" fill="none" stroke-linecap="round" />
    </g>

    <g v-else-if="avatar === 'mouse'">
      <circle cx="5.2" cy="7.6" r="3.4" fill="#b4b6c8" />
      <circle cx="18.8" cy="7.6" r="3.4" fill="#b4b6c8" />
      <circle cx="5.3" cy="7.8" r="1.9" fill="#e9b8c4" />
      <circle cx="18.7" cy="7.8" r="1.9" fill="#e9b8c4" />
      <ellipse cx="12" cy="13.7" rx="7" ry="6.7" fill="#bdc0d0" />
      <ellipse cx="12" cy="15.8" rx="3.2" ry="2.2" fill="#f4eff2" />
      <circle cx="9.1" cy="12.6" r="1.05" fill="#33323d" />
      <circle cx="14.9" cy="12.6" r="1.05" fill="#33323d" />
      <ellipse cx="12" cy="14.8" rx="1.15" ry=".8" fill="#e58ea2" />
      <path d="M5.7 14.4l2 .3M5.8 15.6l2-.1M18.3 14.4l-2 .3M18.2 15.6l-2-.1" stroke="#777988" stroke-width=".45" stroke-linecap="round" />
    </g>

    <g v-else-if="avatar === 'dino'">
      <path d="M8.2 6.4 9.6 2.9 11.4 6.2Z" fill="#5da06b" />
      <path d="M11.2 5.4 13 1.8 14.6 5.6Z" fill="#5da06b" />
      <path d="M14.4 6.3 16.6 3.4 17.2 7Z" fill="#5da06b" />
      <ellipse cx="12" cy="13.2" rx="7.5" ry="7" fill="#86c681" />
      <ellipse cx="12" cy="16.2" rx="4.2" ry="2.6" fill="#c8e8b6" />
      <circle cx="9.1" cy="12.2" r="1.05" fill="#2e4630" />
      <circle cx="15.1" cy="12.2" r="1.05" fill="#2e4630" />
      <circle cx="9.4" cy="11.9" r=".35" fill="#fff" />
      <circle cx="15.4" cy="11.9" r=".35" fill="#fff" />
      <path d="M10 16.4h4" stroke="#4f7f54" stroke-width=".55" stroke-linecap="round" />
      <circle cx="10.6" cy="16.4" r=".55" fill="#fff" />
      <circle cx="12" cy="16.4" r=".55" fill="#fff" />
      <circle cx="13.4" cy="16.4" r=".55" fill="#fff" />
    </g>

    <g v-else-if="avatar === 'peacock'">
      <path d="M8.8 7.2C7.2 4.8 7.8 2.5 9.6 1.9c-.2 1.5.4 2.7 1.5 3.6" fill="#3e9aa6" />
      <path d="M12 6.4c-.5-2.3.4-4 2.2-4.4.2 1.4 1.1 2.4 2.2 2.9" fill="#3e9aa6" />
      <path d="M15 7.3c1.4-1.8 3.1-2.1 4.5-1.2-1 .9-1.3 2-1.1 3.1" fill="#3e9aa6" />
      <circle cx="9.8" cy="2.6" r="1" fill="#f2c35b" />
      <circle cx="14.8" cy="3" r="1" fill="#f2c35b" />
      <circle cx="19.2" cy="4.8" r=".9" fill="#f2c35b" />
      <ellipse cx="12" cy="13.6" rx="7" ry="6.9" fill="#4cb6bf" />
      <circle cx="9" cy="12.2" r="1.05" fill="#243a3f" />
      <circle cx="15" cy="12.2" r="1.05" fill="#243a3f" />
      <path d="M10.3 14.3h3.4l-1.7 2.1Z" fill="#edb24e" />
      <ellipse cx="7.7" cy="15.3" rx="1.2" ry=".7" fill="#8ad9db" opacity=".8" />
      <ellipse cx="16.3" cy="15.3" rx="1.2" ry=".7" fill="#8ad9db" opacity=".8" />
    </g>

    <g v-else-if="avatar === 'parrot'">
      <path d="M10.2 6.6C9.6 4.4 10.3 2.8 11.8 2.3c0 1.2.6 2.2 1.6 2.8" fill="#f09a3e" />
      <path d="M13.2 6.3c.8-1.8 2.1-2.4 3.4-2.1-.7.8-.8 1.7-.5 2.6" fill="#f3c04d" />
      <ellipse cx="12" cy="13.4" rx="7.2" ry="6.9" fill="#e75f5d" />
      <circle cx="9" cy="12" r="2" fill="#fff6ea" />
      <circle cx="9.1" cy="12" r=".95" fill="#3a2a25" />
      <circle cx="14.8" cy="12" r="1.05" fill="#3a2a25" />
      <path d="M12.6 13.2c2 .4 3 1.8 2.7 3.7-.9.1-2-.5-2.9-1.7-.5-.7-.5-1.4.2-2Z" fill="#f5b342" />
      <path d="M12.9 16.5c-1 .5-2.1.5-3 0" stroke="#f5b342" stroke-width="1" stroke-linecap="round" fill="none" />
      <ellipse cx="7.6" cy="14.9" rx="1.2" ry=".7" fill="#f5a09b" opacity=".7" />
    </g>

    <g v-else-if="avatar === 'ladybug'">
      <path d="M9.6 5.8c-.4-1.2-1.2-1.9-2.2-2M14.4 5.8c.4-1.2 1.2-1.9 2.2-2" stroke="#3b3038" stroke-width=".6" fill="none" stroke-linecap="round" />
      <circle cx="7.2" cy="4" r=".8" fill="#3b3038" />
      <circle cx="16.8" cy="4" r=".8" fill="#3b3038" />
      <ellipse cx="12" cy="13.5" rx="7.4" ry="7.2" fill="#e55f5f" />
      <circle cx="7" cy="10.2" r="1.5" fill="#3b2b32" />
      <circle cx="17" cy="10.2" r="1.5" fill="#3b2b32" />
      <circle cx="7.4" cy="16.9" r="1.4" fill="#3b2b32" />
      <circle cx="16.6" cy="16.9" r="1.4" fill="#3b2b32" />
      <circle cx="9.4" cy="13" r="1.05" fill="#2f252b" />
      <circle cx="14.6" cy="13" r="1.05" fill="#2f252b" />
      <path d="M10.8 15.3c.8.6 1.6.6 2.4 0" stroke="#6e3535" stroke-width=".55" fill="none" stroke-linecap="round" />
    </g>

    <g v-else-if="avatar === 'puffer'">
      <path d="M12 3.2l.9 1.8h-1.8ZM20.8 12l-1.8.9v-1.8ZM12 20.8l-.9-1.8h1.8ZM3.2 12l1.8-.9v1.8ZM18.2 5.8l-1.6 1.2-.7-1.6ZM18.2 18.2l-1.2-1.6 1.6-.7ZM5.8 18.2l1.2-1.6.7 1.6ZM5.8 5.8l1.6 1.2-1.6.7Z" fill="#d2a352" />
      <ellipse cx="12" cy="12" rx="7.3" ry="7.2" fill="#f2cb7c" />
      <circle cx="9.1" cy="11.7" r="1.6" fill="#fff" />
      <circle cx="14.9" cy="11.7" r="1.6" fill="#fff" />
      <circle cx="9.2" cy="11.8" r=".85" fill="#3b2d1c" />
      <circle cx="14.8" cy="11.8" r=".85" fill="#3b2d1c" />
      <ellipse cx="12" cy="15.6" rx="1.1" ry="1.35" fill="#d98a7a" />
      <ellipse cx="7.3" cy="14.7" rx="1.2" ry=".7" fill="#f2a38f" opacity=".55" />
      <ellipse cx="16.7" cy="14.7" rx="1.2" ry=".7" fill="#f2a38f" opacity=".55" />
    </g>

    <g v-else-if="avatar === 'crab'">
      <path d="M6.4 9.6c-1.5-1.2-2.4-2.8-2.4-4.6" stroke="#e26f59" stroke-width="1.6" fill="none" stroke-linecap="round" />
      <ellipse cx="4.2" cy="4.6" rx="2.1" ry="1.4" transform="rotate(-30 4.2 4.6)" fill="#e26f59" />
      <path d="M17.6 9.6c1.5-1.2 2.4-2.8 2.4-4.6" stroke="#e26f59" stroke-width="1.6" fill="none" stroke-linecap="round" />
      <ellipse cx="19.8" cy="4.6" rx="2.1" ry="1.4" transform="rotate(30 19.8 4.6)" fill="#e26f59" />
      <ellipse cx="12" cy="14" rx="7.3" ry="6.5" fill="#ea745d" />
      <circle cx="9.1" cy="11.7" r="1.6" fill="#fff" />
      <circle cx="14.9" cy="11.7" r="1.6" fill="#fff" />
      <circle cx="9.2" cy="11.8" r=".8" fill="#3a241d" />
      <circle cx="14.8" cy="11.8" r=".8" fill="#3a241d" />
      <path d="M9.4 15.3c1.5 1.3 3.7 1.3 5.2 0" stroke="#8d3f31" stroke-width=".7" fill="none" stroke-linecap="round" />
      <circle cx="7.5" cy="14.2" r="1" fill="#f4a28f" opacity=".6" />
      <circle cx="16.5" cy="14.2" r="1" fill="#f4a28f" opacity=".6" />
    </g>

    <g v-else-if="avatar === 'snail'">
      <path d="M11.6 7.2c.9-2.2 2.4-3.2 4.6-2.8 2.9.5 4.5 3.2 4.1 5.9-.5 3.2-3.3 4.8-6.2 4.4-1.9-.3-3.2-1.3-3.8-2.8" fill="#d7ab7c" />
      <path d="M14.2 6.4c1.9-.2 3.4 1 3.6 2.8.1 1.8-1.1 3-2.6 3-1.2 0-2.2-.8-2.2-2 0-1 .7-1.7 1.6-1.7.7 0 1.2.5 1.2 1.1" stroke="#a6754b" stroke-width=".8" fill="none" stroke-linecap="round" />
      <ellipse cx="8.8" cy="15.3" rx="5.5" ry="4.6" fill="#eadbac" />
      <path d="M7.4 10.6c-.4-1.9.3-3.4 1.5-4.2M10.1 10.8c.3-1.7 1.3-2.8 2.4-3.2" stroke="#b78e58" stroke-width=".7" fill="none" stroke-linecap="round" />
      <circle cx="8.9" cy="6.4" r="1.15" fill="#fff" />
      <circle cx="12.5" cy="7.6" r="1.15" fill="#fff" />
      <circle cx="8.9" cy="6.5" r=".55" fill="#3c2d20" />
      <circle cx="12.5" cy="7.7" r=".55" fill="#3c2d20" />
      <circle cx="10.8" cy="15" r="1" fill="#3c2d20" />
      <circle cx="6.9" cy="15" r="1" fill="#3c2d20" />
      <path d="M8.3 17.1c.8.6 1.7.6 2.5 0" stroke="#8a6843" stroke-width=".55" fill="none" stroke-linecap="round" />
    </g>

    <g v-else>
      <ellipse cx="12" cy="13.5" rx="7.3" ry="7" fill="#b9c7dd" />
      <circle cx="9.2" cy="12.5" r="1" fill="#3b4653" />
      <circle cx="14.8" cy="12.5" r="1" fill="#3b4653" />
      <path d="M9.8 15.8c1.3 1 3.1 1 4.4 0" stroke="#4f6075" stroke-width=".6" fill="none" stroke-linecap="round" />
    </g>
  </svg>
</template>

<style scoped>
@reference '../../../tailwind.css';

.subagent-avatar-face {
  @apply block size-[76%] overflow-visible;
}
</style>
