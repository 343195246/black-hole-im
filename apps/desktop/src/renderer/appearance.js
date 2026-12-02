'use strict';

const clientAppearance = (() => {
  const root = document.documentElement;
  const keys = { skin: 'blackhole.appearance.skin', theme: 'blackhole.appearance.theme' };
  function apply(kind, value) {
    if (kind === 'skin') root.dataset.skin = value === 'orbit' ? 'orbit' : 'horizon';
    else if (value === 'light' || value === 'dark') root.dataset.theme = value;
    else delete root.dataset.theme;
  }
  function read(kind) {
    let value;
    try { value = localStorage.getItem(keys[kind]); }
    catch { /* Fall back to the built-in appearance when storage is unavailable. */ }
    apply(kind, value);
  }
  for (const kind of Object.keys(keys)) read(kind);
  window.addEventListener('storage', event => {
    for (const [kind, key] of Object.entries(keys)) {
      if (event.key === key || event.key === null) read(kind);
    }
  });
  return {
    save(kind, value) {
      apply(kind, value);
      localStorage.setItem(keys[kind], value);
    },
  };
})();

if (window.blackhole?.coldStart && !matchMedia('(prefers-reduced-motion: reduce)').matches &&
    performance.getEntriesByType('navigation')[0]?.type === 'navigate') {
  // A fresh renderer in this window should paint its destination immediately.
  let firstDocument = true;
  try {
    firstDocument = sessionStorage.getItem('blackhole.launch.seen') !== '1';
    sessionStorage.setItem('blackhole.launch.seen', '1');
  } catch { /* The main process also grants the launch once per window. */ }
  if (firstDocument) document.documentElement.dataset.starting = '';
}
