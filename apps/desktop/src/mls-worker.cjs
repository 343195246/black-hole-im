const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { DesktopError } = require('./api.cjs');

function startMlsWorker(executable, request) {
  const child = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let nextId = 0;
  let ended = false;
  function stop() {
    if (ended) return;
    ended = true;
    child.kill();
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new DesktopError('MLS_WORKER_UNAVAILABLE'));
    }
    pending.clear();
  }
  function write(frame) {
    if (!ended) child.stdin.write(JSON.stringify(frame) + '\n', error => { if (error) stop(); });
  }
  child.on('error', stop);
  child.on('exit', stop);
  child.stdin.on('error', stop);
  createInterface({ input: child.stdout }).on('line', async line => {
    try {
      const frame = JSON.parse(line);
      if (Number.isSafeInteger(frame.http)) {
        const { http, method, path, body } = frame;
        try {
          const value = await request(method, path, body);
          write({ http, ok: true, value });
        } catch (error) { write({ http, ok: false, error: error.code || 'REQUEST_FAILED' }); }
        return;
      }
      const waiter = pending.get(frame.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      pending.delete(frame.id);
      if (frame.ok === true) waiter.resolve(frame.value);
      else waiter.reject(new DesktopError(/^[A-Z_]{1,64}$/.test(frame.error) ? frame.error : 'MLS_INVALID'));
    } catch { stop(); }
  });
  // The native client owns a single durable state per device. Serialize operations
  // while still serving HTTP callbacks from the operation that is in flight.
  let previous = Promise.resolve();
  function run(op, args = {}) {
    const work = previous.then(() => new Promise((resolve, reject) => {
      if (ended) return reject(new DesktopError('MLS_WORKER_UNAVAILABLE'));
      const id = ++nextId;
      const timer = setTimeout(stop, 120000);
      pending.set(id, { resolve, reject, timer });
      write({ ...args, id, op });
    }));
    previous = work.catch(() => {});
    return work;
  }
  return { run, stop };
}

module.exports = { startMlsWorker };
