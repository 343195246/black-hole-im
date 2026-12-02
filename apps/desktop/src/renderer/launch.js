'use strict';

const launchFinished = (async () => {
  const root = document.documentElement;
  if (!root.hasAttribute('data-starting')) return;
  const cover = document.getElementById('launch-cover');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const listeners = new AbortController();
  const { signal } = listeners;
  cover.showModal();

  return new Promise(resolve => {
    function finish() {
      if (signal.aborted) return;
      listeners.abort();
      delete root.dataset.starting;
      cover.close();
      resolve();
    }
    motion.addEventListener('change', event => { if (event.matches) finish(); }, { signal });
    cover.addEventListener('close', () => { if (!cover.open) finish(); }, { signal });
    cover.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      finish();
    }, { signal });
    cover.addEventListener('keydown', event => {
      if (event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      // Consume the rest of this keystroke when focus returns to the login form.
      const key = new AbortController();
      function consume(release) {
        if (release.code !== event.code) return;
        release.preventDefault();
        release.stopImmediatePropagation();
        if (release.type === 'keyup') key.abort();
      }
      window.addEventListener('keydown', consume, { capture: true, signal: key.signal });
      window.addEventListener('keyup', consume, { capture: true, signal: key.signal });
      window.addEventListener('blur', () => key.abort(), { once: true, signal: key.signal });
      finish();
    }, { signal });
    if (motion.matches) return finish();

    function startAnimation() {
      requestAnimationFrame(() => {
        if (signal.aborted) return;
        root.dataset.starting = 'playing';
        const fade = cover.getAnimations().find(animation => animation.animationName === 'lift-launch');
        if (fade) fade.finished.then(finish, finish);
        else finish();
      });
    }
    window.blackhole.whenLaunchVisible().then(granted => {
      if (signal.aborted) return;
      if (!granted) return finish();
      if (performance.getEntriesByName('first-contentful-paint').length) return startAnimation();
      // Electron can report ready-to-show before Chromium presents any content.
      const paint = new PerformanceObserver(list => {
        if (!list.getEntriesByName('first-contentful-paint').length) return;
        paint.disconnect();
        startAnimation();
      });
      paint.observe({ type: 'paint', buffered: true });
      signal.addEventListener('abort', () => paint.disconnect(), { once: true });
    }, finish);
  });
})();
