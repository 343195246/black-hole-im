const { randomUUID } = require('node:crypto');
const { readFile, rename, unlink, writeFile } = require('node:fs/promises');
const { DesktopApi, DesktopError, endpoint } = require('./api.cjs');

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function serverDirectory(filename, allowFixtures, storage) {
  let profiles = [];
  let saving = Promise.resolve();
  const fixtures = address => allowFixtures && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname)
    && new URL(address).protocol === 'http:';
  function address(value) {
    try { return endpoint(value, fixtures(value)); }
    catch { throw new DesktopError('INVALID_ENDPOINT'); }
  }
  const publicProfile = ({ sealedKey, ...profile }) => profile;
  const match = (a, b) => a.url === b.url && a.instanceId === b.instanceId;
  function accessKey(profile) {
    const saved = profiles.find(p => match(profile, p));
    if (!saved?.sealedKey) return;
    try {
      const bound = JSON.parse(storage.decryptString(Buffer.from(saved.sealedKey, 'base64')));
      if (match(profile, bound)) return bound.key;
    } catch {
      // A moved Windows profile must request a new key from its operator.
    }
  }
  return {
    accessKey,
    async load() {
      try {
        const entries = JSON.parse(await readFile(filename, 'utf8'));
        if (!Array.isArray(entries) || entries.some(p => address(p.url) !== p.url || !uuid.test(p.instanceId) ||
          typeof p.name !== 'string')) throw new Error('Invalid server directory.');
        profiles = entries;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
    list: () => profiles.map(publicProfile),
    fixtures,
    async discover(value, expectedId, suppliedKey) {
      const url = address(value);
      if (suppliedKey !== undefined && (!url.startsWith('https://') || !/^[A-Za-z0-9_-]{43}$/.test(suppliedKey))) {
        throw new DesktopError('INSTANCE_KEY_REQUIRED');
      }
      const api = new DesktopApi({ url, fixtures: fixtures(url), instanceId: expectedId,
        accessKey: () => suppliedKey ?? (expectedId && accessKey({ url, instanceId: expectedId })) });
      const info = await api.instance();
      if (!uuid.test(info?.instance_id) || typeof info.name !== 'string' || !info.name.trim() ||
          !['PUBLIC', 'INVITE'].includes(info.access_mode)) throw new DesktopError('INVALID_SERVER');
      return { url, instanceId: info.instance_id, name: info.name.trim().slice(0, 120), accessMode: info.access_mode, requiresAccessKey: api.requiresAccessKey };
    },
    save(profile, suppliedKey) {
      const operation = saving.then(async () => {
        const next = profiles.filter(p => p.url !== profile.url || p.instanceId !== profile.instanceId);
        const entry = publicProfile(profile);
        if (entry.requiresAccessKey) {
          const key = suppliedKey ?? accessKey(profile);
          if (!key || !storage?.isEncryptionAvailable()) throw new DesktopError('SECURE_STORAGE_UNAVAILABLE');
          const bound = JSON.stringify({ url: profile.url, instanceId: profile.instanceId, key });
          entry.sealedKey = storage.encryptString(bound).toString('base64');
        }
        next.unshift(entry);
        const tmp = filename + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
          await rename(tmp, filename);
          profiles = next;
        } finally { await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
      });
      saving = operation.catch(() => {});
      return operation;
    },
  };
}

module.exports = { serverDirectory };
