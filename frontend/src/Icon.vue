<script setup>
defineProps({ name: { type: String, required: true } });
const paths = {
  groups: 'M3 4h13v10H8l-4 3v-3H3z M19 8h2v11h-3v2l-4-2h-4v-2',
  channel: 'M3 9h4l12-5v15L7 14H3z M7 14l2 6h3l-2-5 M7 9v5',
  users: 'M16 20v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M13 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M16 4.5a3 3 0 0 1 0 5.5 M17 14.5a4 4 0 0 1 3 3.8V20',
  video: 'M3 6h12v12H3z M15 10l6-4v12l-6-4',
  queue: 'M4 4h16v12H4z M4 16l2 4h12l2-4 M8 8h8 M8 12h5',
  shield: 'M12 22s7-3.5 7-10V5l-7-3-7 3v7c0 6.5 7 10 7 10z M9 12l2 2 4-4',
  settings: 'M4 6h16 M4 12h16 M4 18h16 M8 4v4 M16 10v4 M10 16v4',
  book: 'M5 3h12a2 2 0 0 1 2 2v15H7a2 2 0 0 1-2-2z M8 7h8 M8 11h6 M5 17h14',
  search: 'M15.5 15.5L20 20 M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0z',
  refresh: 'M20 8v-4m0 4h-4 M20 8a8 8 0 0 0-14-2 M4 16v4m0-4h4 M4 16a8 8 0 0 0 14 2',
  left: 'M20 12H4 M10 6l-6 6 6 6',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3 M5 10h14v11H5z M12 14v3',
  arrow: 'M6 18L18 6 M8 6h10v10',
  chevron: 'M9 6l6 6-6 6',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
};
</script>

<template>
  <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round">
    <path v-if="paths[name]" :d="paths[name]" />
  </svg>
</template>
