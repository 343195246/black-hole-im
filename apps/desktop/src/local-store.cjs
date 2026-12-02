const { app, safeStorage } = require('electron');
const { createPrivateKey, generateKeyPairSync, randomUUID } = require('node:crypto');
const { link, mkdir, readdir, readFile, rename, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');

function localDevices() {
  const directory = join(app.getPath('userData'), 'fixture-devices');
  return {
    async signer(key, create) {
      const file = join(directory, key + '.ed25519');
      const load = async () => createPrivateKey(safeStorage.decryptString(await readFile(file)));
      try { return await load(); }
      catch (error) { if (error.code !== 'ENOENT' || !create) throw error; }
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage unavailable.');
      const pair = generateKeyPairSync('ed25519');
      const sealed = safeStorage.encryptString(pair.privateKey.export({ format: 'pem', type: 'pkcs8' }));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = join(directory, randomUUID() + '.tmp');
      try {
        await writeFile(temp, sealed, { flag: 'wx', mode: 0o600, flush: true });
        await link(temp, file).catch(error => { if (error.code !== 'EEXIST') throw error; });
      } finally { await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
      return load();
    },
    async get(key) {
      try {
        return (await readFile(join(directory, key), 'utf8')).trim();
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async set(key, id) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, randomUUID() + '.tmp');
      await writeFile(temporary, id, { flag: 'wx', mode: 0o600 });
      await rename(temporary, join(directory, key));
    },
  };
}

function localOutbox() {
  const root = join(app.getPath('userData'), 'fixture-outbox');
  const filename = (key, draft) => join(root, key, draft.body.client_message_id + '.draft');
  async function read(file) {
    const sealed = await readFile(file);
    return JSON.parse(safeStorage.decryptString(sealed));
  }

  async function save(directory, file, value) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable.');
    const sealed = safeStorage.encryptString(JSON.stringify(value));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, randomUUID() + '.tmp');
    try {
      await writeFile(temporary, sealed, { flag: 'wx', mode: 0o600, flush: true });
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }

  return {
    async load(key) {
      const directory = join(root, key);
      const files = await readdir(directory).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      return Promise.all(files.filter(name => /^[a-f0-9-]{36}\.draft$/.test(name)).map(async name => {
        const draft = await read(join(directory, name));
        return [draft.body.conversation_id + (draft.scope ? '|' + draft.scope : ''), draft];
      }));
    },
    save(key, draft) {
      return save(join(root, key), filename(key, draft), draft);
    },
    async remove(key, draft) {
      await unlink(filename(key, draft)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    },
    loadSync(key) {
      return read(join(root, key, 'sync.state')).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    },
    saveSync(key, state) {
      return save(join(root, key), join(root, key, 'sync.state'), state);
    },
  };
}

module.exports = { localDevices, localOutbox };
