import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export async function runIsolatedSmoke(settings) {
  const database = process.env.IM_DATABASE_URL || settings.IM_DATABASE_URL;
  const url = URL.parse(database);
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Set IM_DATABASE_URL to a migrated local PostgreSQL database before running smoke.');
  }
  if (process.env.IM_TEST_APP_ID || (process.env.IM_TEST_SECOND_APP_ID && !process.env.IM_TEST_SECOND_API)) {
    throw new Error('An explicit test application ID must be paired with its API URL.');
  }
  const backend = fileURLToPath(new URL('../../backend/', import.meta.url));
  const smoke = fileURLToPath(new URL('./smoke.mjs', import.meta.url));
  const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(IM_|LIVEKIT_)/.test(key)));
  Object.assign(fixtureEnv, {
    IM_DATABASE_URL: database, IM_ADDR: '127.0.0.1:0', IM_DEV_FIXTURES: '1',
    IM_SIGNING_KEY: randomBytes(32).toString('hex'), IM_CLOUD_CONTENT_KEY: randomBytes(32).toString('hex'),
    IM_DEV_SMS_CODE: process.env.IM_DEV_SMS_CODE || settings.IM_DEV_SMS_CODE || '012345',
    IM_DEV_RECOVERY_MAIL_CODE: process.env.IM_DEV_RECOVERY_MAIL_CODE || settings.IM_DEV_RECOVERY_MAIL_CODE || '',
  });
  if (process.env.IM_TEST_CALLS === '1') {
    for (const key of ['IM_CALLS_URL', 'IM_CALLS_INTERNAL_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) {
      fixtureEnv[key] = process.env[key] || settings[key] || '';
    }
  }

  const children = new Set();
  function start(args, options) {
    const child = spawn(process.execPath, args, options);
    children.add(child);
    child.once('close', () => children.delete(child));
    return child;
  }

  async function startNode() {
    const app = 'smoke-' + randomUUID();
    const server = start(['dist/main.js', '--local-strict'], {
      cwd: backend, env: { ...fixtureEnv, IM_APP_ID: app }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: server.stdout });
    try {
      const origin = await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.once('exit', () => reject(new Error('Could not start the smoke fixture. Build the backend and apply its migrations.')));
        lines.on('line', line => {
          const match = /listening at (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
          if (match) resolve(match[1]);
        });
      });
      return { origin, app };
    } finally {
      lines.close();
    }
  }

  function stopChildren() {
    for (const child of children) child.kill();
  }
  const interrupt = () => process.exit(130);
  process.once('exit', stopChildren);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const first = await startNode();
    const second = process.env.IM_TEST_SECOND_API
      ? { origin: process.env.IM_TEST_SECOND_API, app: process.env.IM_TEST_SECOND_APP_ID || '' } : await startNode();
    const runner = start([smoke], {
      stdio: 'inherit', env: {
        ...process.env, IM_TEST_API: first.origin, IM_TEST_APP_ID: first.app,
        IM_TEST_SECOND_API: second.origin, IM_TEST_SECOND_APP_ID: second.app,
      },
    });
    const [code] = await once(runner, 'close');
    return code ?? 1;
  } finally {
    const closed = Array.from(children, child => once(child, 'close'));
    stopChildren();
    await Promise.allSettled(closed);
    process.removeListener('exit', stopChildren);
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
