const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setImmediate } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');

const source = readFileSync(join(__dirname, '../src/renderer/launch.js'), 'utf8');

function launch({ reduced = false } = {}) {
  const root = { dataset: { starting: '' }, hasAttribute: () => true };
  const visible = Promise.withResolvers();
  const fade = Promise.withResolvers();
  const cover = Object.assign(new EventTarget(), {
    showModal() { this.open = true; },
    close() { this.open = false; },
    getAnimations: () => [{ animationName: 'lift-launch', finished: fade.promise }],
  });
  const motion = Object.assign(new EventTarget(), { matches: reduced });
  let notifyPaint;
  const finished = runInNewContext(source + '\nlaunchFinished;', {
    AbortController,
    document: { documentElement: root, getElementById: () => cover },
    matchMedia: () => motion,
    window: { blackhole: { whenLaunchVisible: () => visible.promise } },
    performance: { getEntriesByName: () => [] },
    PerformanceObserver: class {
      constructor(callback) { notifyPaint = () => callback({ getEntriesByName: () => [{}] }); }
      observe() {}
      disconnect() { notifyPaint = undefined; }
    },
    requestAnimationFrame: callback => setImmediate().then(callback),
  });
  return { root, cover, visible, fade, finished, paint: () => notifyPaint?.() };
}

test('the launch animation waits for a visible window and its first contentful paint', async () => {
  const view = launch();
  assert.equal(view.cover.open, true);
  view.visible.resolve(true);
  await setImmediate();
  assert.equal(view.root.dataset.starting, '');
  view.paint();
  await setImmediate();
  assert.equal(view.root.dataset.starting, 'playing');
  view.fade.resolve();
  await view.finished;
  assert.equal(view.cover.open, false);
});

test('skipping before the first paint cancels pending startup work', async () => {
  const view = launch();
  view.cover.dispatchEvent(new Event('click', { cancelable: true }));
  await view.finished;
  view.visible.resolve(true);
  await setImmediate();
  view.paint();
  await setImmediate();
  assert.equal(view.cover.open, false);
  assert.equal(view.root.dataset.starting, undefined);
});

test('reduced motion and an already claimed launch bypass the animation', async () => {
  const reduced = launch({ reduced: true });
  await reduced.finished;
  assert.equal(reduced.cover.open, false);
  const next = launch();
  next.visible.resolve(false);
  await next.finished;
  assert.equal(next.cover.open, false);
});
