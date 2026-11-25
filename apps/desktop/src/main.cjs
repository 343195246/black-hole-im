const { app, BrowserWindow, ipcMain, net, protocol, session } = require('electron');
const { randomUUID } = require('node:crypto');
const { mkdir, readFile, rename, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { DesktopApi, DesktopError } = require('./api.cjs');
const { desktopConfig } = require('./runtime-config.cjs');

const page = 'blackhole://desktop/index.html';
const devTools = !app.isPackaged && process.argv.includes('--black-hole-devtools');
protocol.registerSchemesAsPrivileged([
  { scheme: 'blackhole', privileges: { standard: true, secure: true } },
]);

let window;

function localDevices() {
  const directory = join(app.getPath('userData'), 'fixture-devices');
  return {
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

function loadResources() {
  const renderer = join(__dirname, 'renderer');
  const assets = new Map([
    ['/index.html', join(renderer, 'index.html')],
    ['/style.css', join(renderer, 'style.css')],
    ['/app.js', join(renderer, 'app.js')],
    ['/inter.woff2', require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2')],
  ]);
  protocol.handle('blackhole', request => {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.host !== 'desktop' || url.search || url.hash || !assets.has(url.pathname)) {
      return new Response(null, { status: 404 });
    }
    return net.fetch(pathToFileURL(assets.get(url.pathname)).href);
  });
}

function createWindow() {
  window = new BrowserWindow({
    title: 'Black Hole IM',
    width: 1180, height: 820, minWidth: 560, minHeight: 540,
    backgroundColor: '#000000', autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      devTools,
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  if (devTools) {
    window.webContents.on('before-input-event', (event, input) => {
      if (input.key !== 'F12' || input.type !== 'keyDown' || input.isAutoRepeat) return;
      event.preventDefault();
      window.webContents.openDevTools({ mode: 'bottom' });
    });
  }
  window.on('closed', () => { window = undefined; });
  void window.loadURL(page);
}

app.whenReady().then(async () => {
  const { url, fixtures } = await desktopConfig({ packaged: app.isPackaged });
  if (fixtures) {
    const profile = join(app.getPath('appData'), 'Black Hole IM Dev');
    await mkdir(profile, { recursive: true });
    app.setPath('userData', profile);
  }
  const trace = devTools ? ({ method, route, status, elapsedMs, outcome }) => {
    const summary = `[API] ${method} ${route} ${status ?? outcome} · ${elapsedMs} ms${status && outcome ? ' · ' + outcome : ''}`;
    console.info(summary);
    const contents = window?.webContents;
    if (contents && !contents.isDestroyed()) {
      try {
        contents.send('blackhole:api-trace', summary);
      } catch {
        // A renderer that closes during a request still has a terminal log.
      }
    }
  } : undefined;
  const api = new DesktopApi({ url, fixtures, deviceStore: localDevices(), trace });
  const methods = new Set([
    'mode', 'requestSms', 'register', 'login', 'activate', 'verification', 'approve', 'logout',
    'list', 'search', 'requestFriend', 'decide', 'open', 'revoke', 'history', 'markRead', 'pending', 'send',
  ]);

  loadResources();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  ipcMain.handle('blackhole:command', async (event, command, args) => {
    if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== page || !methods.has(command)) {
      return { ok: false, error: 'FORBIDDEN' };
    }
    try {
      return { ok: true, data: await api[command](args) };
    } catch (error) {
      if (!(error instanceof DesktopError)) return { ok: false, error: 'REQUEST_FAILED' };
      return { ok: false, error: error.code, retryAfter: error.retryAfter };
    }
  });
  createWindow();
}).catch(error => {
  console.error('Desktop startup failed:', error.code ?? error.name);
  app.exit(1);
});

app.on('window-all-closed', () => app.quit());
