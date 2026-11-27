const { app, BrowserWindow, dialog, ipcMain, net, Notification, protocol, safeStorage, session } = require('electron');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { mkdir, readdir, readFile, rename, stat, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { DesktopApi, DesktopError } = require('./api.cjs');
const { Realtime } = require('./realtime.cjs');
const { maxAttachmentSize, mediaType, requestedVideoRange, validVoiceDuration } = require('./attachments.cjs');
const { desktopConfig } = require('./runtime-config.cjs');
const { chatCache } = require('./chat-cache.cjs');

const page = 'blackhole://desktop/index.html';
const devTools = !app.isPackaged && process.argv.includes('--black-hole-devtools');
protocol.registerSchemesAsPrivileged([
  { scheme: 'blackhole', privileges: { standard: true, secure: true, stream: true } },
]);

let window;
let pickedAttachment;
const inlineTransfers = new Map();
const activeVideos = new Map();

function closeVideo(path) {
  activeVideos.get(path)?.controller.abort();
  activeVideos.delete(path);
}

function releaseVideos() {
  for (const controller of inlineTransfers.values()) controller.abort();
  inlineTransfers.clear();
  for (const path of activeVideos.keys()) closeVideo(path);
}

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

function loadResources() {
  const renderer = join(__dirname, 'renderer');
  const assets = new Map([
    ['/index.html', join(renderer, 'index.html')],
    ['/style.css', join(renderer, 'style.css')],
    ['/app.js', join(renderer, 'app.js')],
    ['/voice.js', join(renderer, 'voice.js')],
    ['/inter.woff2', require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2')],
  ]);
  protocol.handle('blackhole', request => {
    const url = new URL(request.url);
    if (url.host !== 'desktop' || url.search || url.hash) {
      return new Response(null, { status: 404 });
    }
    const video = activeVideos.get(url.pathname);
    if (video && ['GET', 'HEAD'].includes(request.method)) {
      const range = request.headers.get('range');
      const bounds = requestedVideoRange(range, video.size);
      const headers = { 'Content-Type': video.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
      if (!bounds) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${video.size}` } });
      const { start, end } = bounds;
      headers['Content-Length'] = String(end - start + 1);
      if (range) headers['Content-Range'] = `bytes ${start}-${end}/${video.size}`;
      const controller = new AbortController();
      const signal = AbortSignal.any([request.signal, controller.signal, video.controller.signal]);
      const body = request.method === 'HEAD' ? null : Readable.from(video.bytes(start, end, signal), { highWaterMark: 1 });
      body?.once('close', () => controller.abort());
      return new Response(body ? Readable.toWeb(body) : null, { status: range ? 206 : 200, headers });
    }
    if (request.method !== 'GET') return new Response(null, { status: 404 });
    if (pickedAttachment?.videoPath === url.pathname) {
      const range = request.headers.get('range');
      return net.fetch(pathToFileURL(pickedAttachment.filename).href,
        range ? { headers: { range } } : undefined);
    }
    if (!assets.has(url.pathname)) return new Response(null, { status: 404 });
    return net.fetch(pathToFileURL(assets.get(url.pathname)).href);
  });
}

function createWindow() {
  window = new BrowserWindow({
    title: 'Black Hole IM',
    width: 1180, height: 820, minWidth: 560, minHeight: 540,
    backgroundColor: '#f5eef1', autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      devTools,
      autoplayPolicy: 'no-user-gesture-required',
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) releaseVideos();
  });
  window.webContents.on('render-process-gone', releaseVideos);
  if (devTools) {
    window.webContents.on('before-input-event', (event, input) => {
      if (input.key !== 'F12' || input.type !== 'keyDown' || input.isAutoRepeat) return;
      event.preventDefault();
      window.webContents.openDevTools({ mode: 'bottom' });
    });
  }
  window.on('closed', () => {
    pickedAttachment = window = undefined;
    releaseVideos();
  });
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
  let cache;
  if (fixtures && safeStorage.isEncryptionAvailable()) {
    try { cache = chatCache(join(app.getPath('userData'), 'cloud-cache.sqlite'), safeStorage); }
    catch { console.warn('Could not open the local chat cache.'); }
  }
  const api = new DesktopApi({ url, fixtures, deviceStore: localDevices(), localState: fixtures ? localOutbox() : undefined, cache, trace });
  const notificationSettings = new Map();
  function rememberConversation(data) {
    if (data?.conversation_id) notificationSettings.set(data.conversation_id, {
      ...notificationSettings.get(data.conversation_id), ...data,
    });
  }
  const realtime = new Realtime(api, update => {
    if (update.error) api.clearCachedSession();
    const contents = window?.webContents;
    if (contents && !contents.isDestroyed()) contents.send('blackhole:realtime', update);
    if (update.snapshot) {
      notificationSettings.clear();
      for (const item of update.snapshot) {
        if (item.type === 'CONVERSATION') rememberConversation(item.data);
      }
    }
    if (!update.events) return;
    for (const event of update.events) {
      if (event.event === 'conversation.updated') rememberConversation(event.data.conversation ?? event.data);
    }
    if (!window || window.isFocused() || !Notification.isSupported() || !update.liveEventIds?.length) return;
    const events = new Set(update.liveEventIds);
    if (update.events.some(event => {
      if (!events.has(event.event_id) || event.event !== 'message.receive' || event.data.content_state === 'RECALLED') return false;
      const conversation = notificationSettings.get(event.data.conversation_id);
      return conversation?.peer_user_id === event.data.sender_user_id && conversation?.muted === false;
    })) new Notification({ title: 'Black Hole IM', body: '你收到一条新消息。' }).show();
  });
  app.once('before-quit', () => {
    realtime.stop();
    cache?.close();
  });
  const methods = new Set([
    'mode', 'requestSms', 'register', 'login', 'activate', 'verification', 'approve', 'logout',
    'list', 'search', 'requestFriend', 'decide', 'open', 'revoke', 'history', 'markRead', 'pending', 'send',
    'pickAttachment', 'sendAttachment', 'previewAttachment', 'thumbnailAttachment',
    'profile', 'updateProfile', 'sendVoice',
    'restoreSession', 'cachedConversations', 'cachedHistory', 'clearMediaCache',
    'loadInlineVideo', 'cancelInlineVideo', 'openVideo', 'closeVideo', 'saveAttachment',
    'removeContact', 'blockContact', 'unblockContact', 'conversationSettings', 'recallMessage', 'deleteMessageView',
    'startRealtime',
    'createGroup', 'groupDetails', 'listGroups', 'groupMembers', 'groupInvites', 'inviteGroupMember', 'room',
    'decideGroupInvite', 'removeGroupMember', 'setGroupRole', 'transferGroup',
    'report', 'reportStatus',
    'requestRecoveryEmail', 'bindRecoveryEmail', 'issueRecoveryCode', 'requestPasswordReset', 'confirmPasswordReset',
  ]);

  loadResources();
  const microphone = (contents, permission, details, audio) => fixtures && contents === window?.webContents &&
    permission === 'media' && details.isMainFrame && details.requestingUrl === page && audio;
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(Boolean(microphone(contents, permission, details,
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'))));
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    Boolean(microphone(contents, permission, details, details.mediaType === 'audio')));
  ipcMain.handle('blackhole:command', async (event, command, args) => {
    if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== page || !methods.has(command)) {
      return { ok: false, error: 'FORBIDDEN' };
    }
    try {
      const progress = (direction, id = args) => detail => {
        if (event.sender.isDestroyed()) return;
        try {
          event.sender.send('blackhole:attachment-progress', { ...detail, direction, id });
        } catch {
          // Closing the window should not interrupt an in-flight transfer.
        }
      };
      if (command === 'pickAttachment') {
        if (!fixtures) throw new DesktopError('FIXTURE_SERVER_REQUIRED');
        const { conversationId, scope } = args ?? {};
        if (api.pendingAttachment(conversationId, scope)) return { ok: true, data: { pending: true } };
        if (api.pending(args)) throw new DesktopError('RETRY_PREVIOUS_MESSAGE');
        pickedAttachment = undefined;
        const picked = await dialog.showOpenDialog(window, { properties: ['openFile'], title: '选择媒体或文件' });
        if (picked.canceled) return { ok: true, data: null };
        const filename = picked.filePaths[0];
        if ((await stat(filename)).size > maxAttachmentSize) throw new DesktopError('PAYLOAD_TOO_LARGE');
        const token = randomUUID();
        const videoPath = mediaType(filename)?.startsWith('video/') ? '/picked-video/' + token : undefined;
        pickedAttachment = { conversationId, scope, token, filename, videoPath };
        return { ok: true, data: { token, ...(videoPath ? { videoUrl: 'blackhole://desktop' + videoPath } : {}) } };
      }
      if (command === 'sendAttachment') {
        const { conversationId, token, poster, encryptionMode, replyTo, topicId, scope } = args ?? {};
        const emit = progress('upload', conversationId);
        if (api.pendingAttachment(conversationId, scope)) {
          return { ok: true, data: await api.sendAttachment(conversationId, undefined, emit, undefined, encryptionMode, replyTo, topicId, scope) };
        }
        const picked = pickedAttachment;
        if (!picked || picked.conversationId !== conversationId || picked.scope !== scope || picked.token !== token) {
          throw new DesktopError('REQUEST_INVALID');
        }
        pickedAttachment = undefined;
        return { ok: true, data: await api.sendAttachment(conversationId, picked.filename, emit, poster, encryptionMode, replyTo, topicId, scope) };
      }
      if (command === 'sendVoice') {
        const { conversationId, scope, encryptionMode, replyTo, topicId, bytes, duration } = args ?? {};
        if (!ArrayBuffer.isView(bytes) || !validVoiceDuration(duration, bytes.byteLength)) {
          throw new DesktopError('REQUEST_INVALID');
        }
        const voice = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (voice.toString('ascii', 0, 4) !== 'RIFF' || voice.toString('ascii', 8, 12) !== 'WAVE') {
          throw new DesktopError('REQUEST_INVALID');
        }
        return { ok: true, data: await api.sendAttachment(conversationId, '语音.wav', progress('upload', conversationId),
          undefined, encryptionMode, replyTo, topicId, scope, { bytes: voice, duration }) };
      }
      if (command === 'previewAttachment') {
        return { ok: true, data: await api.previewAttachment(args, progress('preview')) };
      }
      if (command === 'thumbnailAttachment') {
        return { ok: true, data: await api.previewAttachment(args, undefined, true) };
      }
      if (command === 'loadInlineVideo') {
        const { id, requestId } = args ?? {};
        if (!Number.isSafeInteger(requestId) || inlineTransfers.has(requestId)) throw new DesktopError('REQUEST_INVALID');
        const controller = new AbortController();
        inlineTransfers.set(requestId, controller);
        try {
          return { ok: true, data: await api.previewAttachment(id, undefined, true, controller.signal) };
        } finally {
          if (inlineTransfers.get(requestId) === controller) inlineTransfers.delete(requestId);
        }
      }
      if (command === 'cancelInlineVideo') {
        inlineTransfers.get(args)?.abort();
        return { ok: true };
      }
      if (command === 'openVideo') {
        const entry = api.streamableVideo(args);
        const path = '/stream-video/' + randomUUID();
        activeVideos.set(path, { ...entry, controller: new AbortController(),
          bytes: (start, end, signal) => api.videoBytes(args, start, end, signal) });
        return { ok: true, data: 'blackhole://desktop' + path };
      }
      if (command === 'closeVideo') {
        if (typeof args === 'string' && args.startsWith('blackhole://desktop/stream-video/')) closeVideo(new URL(args).pathname);
        return { ok: true };
      }
      if (command === 'saveAttachment') {
        const picked = await dialog.showSaveDialog(window, { defaultPath: api.attachmentName(args) });
        if (picked.canceled) return { ok: true, data: false };
        await api.saveAttachment(args, picked.filePath, progress('download'));
        return { ok: true, data: true };
      }
      if (command === 'logout') {
        realtime.stop();
        notificationSettings.clear();
        pickedAttachment = undefined;
        releaseVideos();
      }
      if (command === 'startRealtime') {
        api.realtimeCredentials();
        realtime.start();
        return { ok: true };
      }
      if (command === 'conversationSettings') {
        const data = await api.conversationSettings(args);
        rememberConversation({ conversation_id: args.conversationId, ...data });
        return { ok: true, data };
      }
      if (command === 'history') {
        const run = realtime.run;
        const data = await api.history(args);
        if (run) realtime.recordHistory(data.items, run);
        return { ok: true, data };
      }
      if (command === 'list' && args === 'conversations') {
        const data = await api.list(args);
        for (const conversation of data.items) rememberConversation(conversation);
        return { ok: true, data };
      }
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
