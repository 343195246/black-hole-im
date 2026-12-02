const { randomUUID } = require('node:crypto');
const { readFile, rename, unlink, writeFile } = require('node:fs/promises');
const { DesktopApi, DesktopError, endpoint } = require('./api.cjs');

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function serverDirectory(filename, allowFixtures) {
  let profiles = [];
  let saving = Promise.resolve();
  const fixtures = address => allowFixtures && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname)
    && new URL(address).protocol === 'http:';
  function address(value) {
    try { return endpoint(value, fixtures(value)); }
    catch { throw new DesktopError('INVALID_ENDPOINT'); }
  }
  return {
    async load() {
      try {
        const entries = JSON.parse(await readFile(filename, 'utf8'));
        if (!Array.isArray(entries) || entries.some(p => address(p.url) !== p.url || !uuid.test(p.instanceId) ||
          typeof p.name !== 'string')) throw new Error('Invalid server directory.');
        profiles = entries;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
    list: () => profiles.map(p => ({ ...p })),
    fixtures,
    async discover(value) {
      const url = address(value);
      const api = new DesktopApi({ url, fixtures: fixtures(url) });
      const info = await api.instance();
      if (!uuid.test(info?.instance_id) || typeof info.name !== 'string' || !info.name.trim() ||
          !['PUBLIC', 'INVITE'].includes(info.access_mode)) throw new DesktopError('INVALID_SERVER');
      return { url, instanceId: info.instance_id, name: info.name.trim().slice(0, 120), accessMode: info.access_mode };
    },
    save(profile) {
      const operation = saving.then(async () => {
        const next = profiles.filter(p => p.url !== profile.url || p.instanceId !== profile.instanceId);
        next.unshift(profile);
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
