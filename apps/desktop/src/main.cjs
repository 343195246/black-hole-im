const { app, protocol, safeStorage } = require('electron');
const { mkdir } = require('node:fs/promises');
const { join } = require('node:path');
const { DesktopError } = require('./api.cjs');
const { chatCache } = require('./chat-cache.cjs');
const { desktopConfig } = require('./runtime-config.cjs');
const { serverDirectory } = require('./server-directory.cjs');
const { createServerWindow } = require('./server-window.cjs');

protocol.registerSchemesAsPrivileged([
  { scheme: 'blackhole', privileges: { standard: true, secure: true, stream: true } },
]);

async function start() {
  const config = await desktopConfig({ packaged: app.isPackaged });
  if (config.fixtures && !app.commandLine.hasSwitch('user-data-dir')) {
    app.setPath('userData', join(app.getPath('appData'), 'Black Hole IM Dev'));
  }
  const root = app.getPath('userData');
  await mkdir(root, { recursive: true });
  if (!app.requestSingleInstanceLock()) return app.quit();
  const directory = serverDirectory(join(root, 'servers.json'), config.fixtures, safeStorage);
  await directory.load();
  let cache;
  if (safeStorage.isEncryptionAvailable()) {
    try { cache = chatCache(join(root, 'cloud-cache.sqlite'), safeStorage); }
    catch { console.warn('Could not open the local chat cache.'); }
  }
  app.on('will-quit', () => cache?.close());
  const windows = new Map();
  let firstWindow = true;
  function show(profile, pendingDefault) {
    const key = profile.url + '|' + (profile.instanceId || '');
    let surface = windows.get(key);
    if (!surface) {
      surface = createServerWindow(profile, { directory, openServer, cache, firstWindow, pendingDefault });
      windows.set(key, surface);
      surface.once('closed', () => windows.delete(key));
      if (firstWindow) {
        firstWindow = false;
        surface.once('ready-to-show', () => surface.show());
        return;
      }
    }
    if (surface.isMinimized()) surface.restore();
    surface.show();
    surface.focus();
  }
  async function openServer(selected, accessKey, verifiedDefault) {
    const current = verifiedDefault ?? await directory.discover(selected?.url, selected?.instanceId, accessKey);
    if (current.instanceId !== selected?.instanceId) throw new DesktopError('INSTANCE_CHANGED');
    const previous = directory.list().find(p => p.url === current.url && p.instanceId === current.instanceId);
    if (previous?.legacyStorage) current.legacyStorage = true;
    const changed = accessKey !== undefined && accessKey !== directory.accessKey(current);
    await directory.save(current, accessKey);
    if (changed) windows.get(current.url + '|' + current.instanceId)?.reload();
    show(current);
  }
  app.on('second-instance', () => {
    const current = directory.list()[0];
    if (current) show(current);
  });
  const saved = directory.list()[0];
  if (saved) return show(saved);

  const setup = { url: config.url, name: '选择服务器' };
  const discovery = directory.discover(config.url).then(profile => {
    if (directory.fixtures(profile.url)) profile.legacyStorage = true;
    return profile;
  }, error => ({ ...setup, ...(error.code === 'INSTANCE_KEY_REQUIRED' && { keyChallenge: error.instanceId }) }));
  // A slow first-run discovery can finish in the background while the user selects a node.
  const initial = await Promise.race([discovery, new Promise(resolve => setTimeout(resolve, 160))]);
  if (!initial) return show(setup, discovery);
  if (initial.instanceId) {
    await directory.save(initial);
  }
  show(initial);
}

app.whenReady().then(start).catch(error => {
  console.error('Desktop startup failed:', error.code ?? error.name);
  app.exit(1);
});

app.on('window-all-closed', () => app.quit());
