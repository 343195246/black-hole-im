import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DesktopApi } from '../src/api.cjs';
import { startMlsWorker } from '../src/mls-worker.cjs';

const bundle = fileURLToPath(new URL('../out/mls/bundle/', import.meta.url));

export function desktopPeerOptions({ url, instanceId, accessKey, directory, cache }) {
  const origin = new URL(url);
  if (origin.origin !== url || origin.protocol !== 'https:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(instanceId)) throw Error('INVALID_LOCAL_TEST_SERVER');
  const devices = new Map();
  const signers = new Map();
  return { url, instanceId, fixtures: false, cache, accessKey: () => accessKey, deviceStore: {
    get: k => devices.get(k), set: (k, v) => devices.set(k, v), signer(k, create) {
      if (!signers.has(k) && create) signers.set(k, generateKeyPairSync('ed25519').privateKey);
      return signers.get(k);
    },
  }, async mlsFactory(owner, args, http) {
    const worker = startMlsWorker(join(bundle, 'bin', 'worker.exe'), http);
    try {
      await worker.run('open', { ...args, directory: join(directory, owner), libraryPath: join(bundle, 'lib', 'openmls_frb.dll') });
      return worker;
    } catch (error) { worker.stop(); throw error; }
  } };
}

// Used by the cross-client test process. Credentials and synthetic texts travel
// through anonymous pipes. No request is accepted outside the local TLS server.
async function run() {
  const directory = await mkdtemp(join(tmpdir(), 'bh-desktop-peer-'));
  const input = createInterface({ input: process.stdin });
  let api;
  try {
    for await (const line of input) {
      let id, op;
      try {
        const frame = JSON.parse(line);
        ({ id, op } = frame);
        if (!Number.isSafeInteger(id)) throw Error('INVALID_RPC');
        const args = frame.args ?? frame;
        let value;
        if (op === 'open' && !api) {
          api = new DesktopApi(desktopPeerOptions({ ...args, directory }));
          value = await api.instance();
        } else if (op === 'close') value = true;
        else if (!api) throw Error('OPEN_FIRST');
        else if (op === 'requestFriend' || op === 'openDirect') {
          value = await api[op === 'openDirect' ? 'open' : 'requestFriend'](args.userId);
        } else if (op === 'unverifiedDevices') value = await api.unverifiedDevices(args.conversationId);
        else if (['profile', 'activate', 'replenishKeys', 'deviceFingerprint'].includes(op)) value = await api[op]();
        else if (['requestSms', 'register', 'login', 'decide', 'trustDevices', 'history', 'send', 'markRead'].includes(op)) value = await api[op](args);
        else throw Error('INVALID_RPC');
        process.stdout.write(JSON.stringify({ id, ok: true, value: value ?? null }) + '\n');
        if (op === 'close') break;
      } catch (error) {
        const code = error.code ?? error.message;
        process.stdout.write(JSON.stringify({ id, ok: false, error: /^[A-Z_]{1,64}$/.test(code) ? code : 'REQUEST_FAILED' }) + '\n');
      }
    }
  } finally {
    input.close();
    api?.stopEncryption();
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await run();
