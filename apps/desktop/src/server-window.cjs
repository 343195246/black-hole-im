const { app, BrowserWindow, clipboard, dialog, nativeImage, nativeTheme, net, Notification, session } = require('electron');
const { createHash, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { access, mkdir, stat } = require('node:fs/promises');
const { basename, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { DesktopApi, DesktopError } = require('./api.cjs');
const { Realtime, hasLiveMessageAlert } = require('./realtime.cjs');
const { startMlsWorker } = require('./mls-worker.cjs');
const { localDevices, localOutbox } = require('./local-store.cjs');
const { albumLimit, maxAttachmentSize, mediaType, requestedVideoRange, validVoiceDuration } = require('./attachments.cjs');

const page = 'blackhole://desktop/index.html';
const callPage = 'blackhole://desktop/call.html';
const windowIcon = process.platform === 'win32' ? join(__dirname, 'renderer', 'brand', 'app-icon.ico') : undefined;
const devTools = !app.isPackaged && process.argv.includes('--black-hole-devtools');

function createServerWindow(profile, { directory, openServer, cache, firstWindow, pendingDefault }) {
  const fixtures = profile.instanceId && directory.fixtures(profile.url);
  const key = createHash('sha256').update(profile.url + '|' + (profile.instanceId || 'setup')).digest('hex');
  const browserSession = session.fromPartition('persist:im-' + key);
  let window;
  let callWindow;
  let callContext;
  let cameraPreviewUntil = 0;
  let accountDisabledNotice = false;
  let pickedAttachment;
  let serverCandidate;
  let defaultCandidate;
  const mediaTransfers = new Map();
  const activeVideos = new Map();

  function closeVideo(path) {
    activeVideos.get(path)?.controller.abort();
    activeVideos.delete(path);
  }

  function releaseMedia() {
    for (const controller of mediaTransfers.values()) controller.abort();
    mediaTransfers.clear();
    for (const path of activeVideos.keys()) closeVideo(path);
  }

  function loadResources() {
    const renderer = join(__dirname, 'renderer');
    const assets = new Map([
      ['/index.html', join(renderer, 'index.html')],
      ['/style.css', join(renderer, 'style.css')],
      ['/appearance.css', join(renderer, 'appearance.css')],
      ['/appearance.js', join(renderer, 'appearance.js')],
      ['/launch.js', join(renderer, 'launch.js')],
      ['/brand/horizon-mark.png', join(renderer, 'brand', 'horizon-mark.png')],
      ['/wallpapers/horizon-light.webp', join(renderer, 'wallpapers', 'horizon-light.webp')],
      ['/wallpapers/horizon-dark.webp', join(renderer, 'wallpapers', 'horizon-dark.webp')],
      ['/wallpapers/orbit-light.webp', join(renderer, 'wallpapers', 'orbit-light.webp')],
      ['/wallpapers/orbit-dark.webp', join(renderer, 'wallpapers', 'orbit-dark.webp')],
      ['/app.js', join(renderer, 'app.js')],
      ['/voice.js', join(renderer, 'voice.js')],
      ['/calls.js', join(renderer, 'calls.js')],
      ['/call.html', join(renderer, 'call.html')],
      ['/call-window.js', join(renderer, 'call-window.js')],
      ['/call.css', join(renderer, 'call.css')],
      ['/livekit.js', require.resolve('livekit-client')],
      ['/inter.woff2', require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2')],
    ]);
    for (const sound of ['message', 'voice-call', 'video-call']) {
      assets.set('/assets/sounds/' + sound + '.wav', join(renderer, 'assets', 'sounds', sound + '.wav'));
    }
    browserSession.protocol.handle('blackhole', request => {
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
      const pickedFile = pickedAttachment?.files.find(file => file.previewPath === url.pathname);
      if (pickedFile) {
        const range = request.headers.get('range');
        return net.fetch(pathToFileURL(pickedFile.filename).href,
          range ? { headers: { range } } : undefined);
      }
      if (!assets.has(url.pathname)) return new Response(null, { status: 404 });
      return net.fetch(pathToFileURL(assets.get(url.pathname)).href);
    });
  }

  function closeCallWindow() {
    callContext = undefined;
    callWindow?.destroy();
    callWindow = undefined;
  }

  function updateCallWindow(state, choices, show) {
    if (accountDisabledNotice || !state?.is_this_device || state.state === 'ENDED' || state.participation === 'LEFT') {
      closeCallWindow();
      return;
    }
    if (!callWindow && !show) return;
    if (callContext?.state.id !== state.id) closeCallWindow();
    callContext = { state, choices: choices ?? callContext?.choices ?? {} };
    if (!callWindow) {
      callWindow = new BrowserWindow({
        icon: windowIcon,
        title: 'Black Hole IM · 通话', show: false, autoHideMenuBar: true,
        width: 740, height: 580, minWidth: 400, minHeight: 420,
        backgroundColor: '#211a22',
        webPreferences: { session: browserSession, preload: join(__dirname, 'call-preload.cjs'), sandbox: true, contextIsolation: true,
          nodeIntegration: false, autoplayPolicy: 'no-user-gesture-required' },
      });
      const surface = callWindow;
      surface.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      surface.webContents.on('will-navigate', event => event.preventDefault());
      surface.on('close', event => { event.preventDefault(); surface.minimize(); });
      surface.webContents.on('render-process-gone', () => { if (callWindow === surface) closeCallWindow(); });
      surface.once('ready-to-show', () => surface.show());
      surface.webContents.ipc.handle('blackhole:call-window', handleCall);
      void surface.loadURL(callPage);
    } else {
      callWindow.webContents.send('blackhole:call-state', callContext);
      if (show) { callWindow.restore(); callWindow.show(); callWindow.focus(); }
    }
  }

  function createWindow() {
    window = new BrowserWindow({
      icon: windowIcon,
      title: 'Black Hole IM · ' + profile.name,
      show: !firstWindow,
      width: 1180, height: 820, minWidth: 560, minHeight: 540,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#121519' : '#f5f0e8', autoHideMenuBar: true,
      webPreferences: { session: browserSession,
        preload: join(__dirname, 'preload.cjs'),
        additionalArguments: firstWindow ? ['--blackhole-cold-start'] : [],
        devTools,
        autoplayPolicy: 'no-user-gesture-required',
        sandbox: true, contextIsolation: true, nodeIntegration: false,
      },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const syncForeground = () => {
      if (window && !window.webContents.isDestroyed()) window.webContents.send('blackhole:foreground', isForeground());
    };
    for (const event of ['show', 'hide', 'focus', 'blur', 'minimize', 'restore']) window.on(event, syncForeground);
    window.webContents.on('devtools-focused', syncForeground);
    window.webContents.on('devtools-closed', syncForeground);
    window.webContents.ipc.handle('blackhole:foreground', () => isForeground());
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('will-attach-webview', event => event.preventDefault());
    window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) releaseMedia();
    });
    window.webContents.on('render-process-gone', releaseMedia);
    if (devTools) {
      window.webContents.on('before-input-event', (event, input) => {
        if (input.key !== 'F12' || input.type !== 'keyDown' || input.isAutoRepeat) return;
        event.preventDefault();
        window.webContents.openDevTools({ mode: 'bottom' });
      });
    }
    window.on('closed', () => {
      closeCallWindow();
      pickedAttachment = window = undefined;
      releaseMedia();
    });
    window.on('page-title-updated', event => event.preventDefault());
    window.webContents.ipc.handle('blackhole:command', handleCommand);
    if (firstWindow) {
      let claimed = false;
      window.webContents.ipc.handle('blackhole:launch-visible', async event => {
        if (claimed || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== page) return false;
        claimed = true;
        if (!window.isVisible()) await new Promise(resolve => window.once('show', resolve));
        return true;
      });
    }
    void window.loadURL(page);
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
  async function mlsFactory(owner, args, request) {
    const directory = join(app.getPath('userData'), 'mls', owner);
    const bundle = app.isPackaged ? join(process.resourcesPath, 'mls') : join(__dirname, '../out/mls/bundle');
    const executable = join(bundle, 'bin', 'worker.exe');
    await access(executable).catch(() => { throw new DesktopError('MLS_WORKER_UNAVAILABLE'); });
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const worker = startMlsWorker(executable, request);
    try {
      await worker.run('open', { ...args, directory, libraryPath: join(bundle, 'lib', 'openmls_frb.dll') });
      return worker;
    } catch (error) { worker.stop(); throw error; }
  }
  const api = profile.instanceId && new DesktopApi({ url: profile.url, fixtures, instanceId: profile.instanceId, legacyStorage: profile.legacyStorage,
    accessKey: () => directory.accessKey(profile),
    deviceStore: localDevices(), localState: localOutbox(), cache, trace, mlsFactory, onAccountDisabled() {
      accountDisabledNotice = true;
      stopSessionActivity();
      if (window && !window.isDestroyed()) {
        if (window.isMinimized()) window.restore();
        window.show();
        window.webContents.send('blackhole:realtime', { error: 'ACCOUNT_DISABLED' });
      }
    } });
  const notificationSettings = new Map();
  function isForeground() {
    return Boolean(window && !window.isDestroyed() && !window.isMinimized() &&
      (window.isFocused() || window.webContents.isDevToolsFocused()));
  }
  let ringNotice;
  let notifiedOffer;
  let ringRevision = 0;
  async function refreshRingNotice() {
    if (!window || !Notification.isSupported()) return;
    const revision = ++ringRevision;
    const { call, enabled } = await api.calls({ operation: 'active' });
    if (!window || revision !== ringRevision) return;
    if (!enabled || call?.state !== 'RINGING' || call.direction !== 'INCOMING' || call.muted) {
      ringNotice?.close();
      return;
    }
    if (notifiedOffer === call.id || isForeground()) return;
    notifiedOffer = call.id;
    ringNotice?.close();
    ringNotice = new Notification({
      title: profile.name,
      body: call.media_mode === 'VIDEO' ? '你有一通视频来电。' : '你有一通语音来电。',
    });
    ringNotice.on('click', () => { window?.show(); window?.focus(); });
    ringNotice.show();
  }
  function rememberConversation(data) {
    if (data?.conversation_id) notificationSettings.set(data.conversation_id, {
      ...notificationSettings.get(data.conversation_id), ...data,
    });
  }
  function stopSessionActivity() {
    ringRevision++;
    cameraPreviewUntil = 0;
    closeCallWindow();
    ringNotice?.close();
    notifiedOffer = undefined;
    realtime.stop();
    notificationSettings.clear();
    pickedAttachment = undefined;
    releaseMedia();
  }
  const realtime = new Realtime(api, update => {
    if (update.error === 'ACCOUNT_DISABLED') {
      api.disableSession();
      return;
    }
    if (update.error) {
      ringRevision++;
      api.clearCachedSession();
      closeCallWindow();
      ringNotice?.close();
    }
    if (update.snapshot) {
      notificationSettings.clear();
      for (const item of update.snapshot) {
        if (item.type === 'CONVERSATION') rememberConversation(item.data);
      }
    }
    if (update.events?.some(event => event.event === 'call.updated')) {
      void refreshRingNotice().catch(() => {});
    }
    for (const event of update.events ?? []) {
      if (event.event !== 'conversation.updated') continue;
      if (event.data.visible === false) notificationSettings.delete(event.data.conversation_id);
      else rememberConversation(event.data.conversation ?? event.data);
    }
    if (!window) return;
    const messageAlert = hasLiveMessageAlert(update, notificationSettings);
    const focused = isForeground();
    const contents = window.webContents;
    if (!contents.isDestroyed()) contents.send('blackhole:realtime',
      messageAlert && focused ? { ...update, messageAlert: true } : update);
    if (messageAlert && !focused && Notification.isSupported()) {
      const notice = new Notification({ title: profile.name, body: '你收到一条新消息。' });
      notice.on('click', () => { window?.show(); window?.focus(); });
      notice.show();
    }
  });
  const methods = new Set([
    'servers', 'defaultServer', 'discoverServer', 'openServer', 'replenishKeys', 'unverifiedDevices', 'trustDevices', 'deviceFingerprint',
    'mode', 'instance', 'requestSms', 'register', 'login', 'activate', 'verification', 'approve', 'logout',
    'list', 'search', 'requestFriend', 'decide', 'open', 'revoke', 'history', 'markRead', 'pending', 'send',
    'pickAttachment', 'discardPickedAttachment', 'sendAttachment', 'forwardMedia', 'previewAttachment', 'thumbnailAttachment',
    'profile', 'updateProfile', 'copyUsername', 'sendVoice',
    'restoreSession', 'cachedConversations', 'cachedHistory', 'clearMediaCache',
    'loadInlineVideo', 'cancelInlineVideo', 'cancelMediaLoad', 'openVideo', 'closeVideo', 'saveAttachment',
    'removeContact', 'blockContact', 'unblockContact', 'conversationSettings', 'recallMessage', 'deleteMessageView',
    'startRealtime', 'calls', 'callPreview', 'callSurface',
    'createGroup', 'groupDetails', 'listGroups', 'groupMembers', 'groupInvites', 'inviteGroupMember', 'room',
    'decideGroupInvite', 'removeGroupMember', 'setGroupRole', 'transferGroup',
    'report', 'reportStatus',
    'requestRecoveryEmail', 'bindRecoveryEmail', 'issueRecoveryCode', 'requestPasswordReset', 'confirmPasswordReset',
  ]);

  loadResources();
  const microphone = (contents, permission, details, audio) => contents === window?.webContents &&
    permission === 'media' && details.isMainFrame && details.requestingUrl === page && audio;
  const capture = (contents, permission, details, types) => permission === 'media' && details.isMainFrame &&
    Boolean(types?.length) && ((contents === callWindow?.webContents && details.requestingUrl === callPage &&
      callContext?.state.is_this_device && ['PREPARING', 'CONNECTING', 'ACTIVE'].includes(callContext.state.state) &&
      types.every(type => type === 'audio' || type === 'video')) ||
      (contents === window?.webContents && details.requestingUrl === page && Date.now() < cameraPreviewUntil &&
        types.length === 1 && types[0] === 'video'));
  browserSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(Boolean(microphone(contents, permission, details,
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio') || capture(contents, permission, details, details.mediaTypes))));
  browserSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    Boolean(microphone(contents, permission, details, details.mediaType === 'audio') ||
      capture(contents, permission, details, [details.mediaType])));
  async function handleCall(event, operation, args) {
    if (event.sender !== callWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== callPage || !callContext) return { ok: false, error: 'FORBIDDEN' };
    const call = callContext.state;
    try {
      if (operation === 'state') return { ok: true, data: callContext };
      if (operation === 'minimize') { callWindow.minimize(); return { ok: true }; }
      if (operation === 'token') return { ok: true, data: await api.calls({ operation, call: call.id }) };
      if (operation === 'action' && ['END', 'LEAVE', 'CANCEL', 'REMOVE_PARTICIPANT'].includes(args?.action)) {
        const data = await api.calls({ operation, call: call.id, request: randomUUID(), ...args });
        if (callContext?.state.id === call.id) updateCallWindow(data, undefined, false);
        window?.webContents.send('blackhole:call-refresh');
        return { ok: true, data };
      }
      return { ok: false, error: 'FORBIDDEN' };
    } catch (error) { return { ok: false, error: error instanceof DesktopError ? error.code : 'REQUEST_FAILED' }; }
  }
  async function handleCommand(event, command, args) {
    if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== page || !methods.has(command)) {
      return { ok: false, error: 'FORBIDDEN' };
    }
    try {
      if (command === 'servers') return { ok: true, data: { current: profile, saved: directory.list(), checkingDefault: Boolean(pendingDefault) } };
      if (command === 'defaultServer') {
        defaultCandidate = await pendingDefault;
        return { ok: true, data: defaultCandidate };
      }
      if (command === 'discoverServer') {
        const { url, instanceId, accessKey } = typeof args === 'string' ? { url: args } : args;
        serverCandidate = undefined;
        const found = await directory.discover(url, instanceId, accessKey);
        serverCandidate = { url: found.url, instanceId: found.instanceId, accessKey };
        return { ok: true, data: found };
      }
      if (command === 'openServer') {
        const key = serverCandidate?.url === args.url && serverCandidate.instanceId === args.instanceId
          ? serverCandidate.accessKey : undefined;
        serverCandidate = undefined;
        const verified = args.useDefault === true && defaultCandidate?.instanceId &&
          defaultCandidate.url === args.url && defaultCandidate.instanceId === args.instanceId ? defaultCandidate : undefined;
        defaultCandidate = undefined;
        await openServer(args, key, verified);
        if (!profile.instanceId) setImmediate(() => window?.close());
        return { ok: true };
      }
      if (!profile.instanceId) throw new DesktopError('SERVER_REQUIRED');
      if (accountDisabledNotice && (command === 'restoreSession' || command === 'login')) {
        throw new DesktopError('ACCOUNT_DISABLED', 403);
      }
      if (command === 'copyUsername') {
        if (typeof args !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{2,31}$/.test(args)) throw new DesktopError('REQUEST_INVALID');
        clipboard.writeText(args);
        return { ok: true };
      }
      if (command === 'calls' && args?.operation === 'token') throw new DesktopError('FORBIDDEN');
      if (command === 'callPreview') {
        cameraPreviewUntil = args === true && (await api.calls({ operation: 'active' })).enabled ? Date.now() + 30000 : 0;
        return { ok: true, data: cameraPreviewUntil > 0 };
      }
      if (command === 'callSurface') {
        const current = await api.calls({ operation: 'active' });
        updateCallWindow(current.call?.id === args?.id ? current.call : null, args?.choices, args?.show === true);
        return { ok: true };
      }
      const progress = (direction, id = args, requestId) => detail => {
        if (event.sender.isDestroyed()) return;
        try {
          event.sender.send('blackhole:attachment-progress', { ...detail, direction, id, requestId });
        } catch {
          // Closing the window should not interrupt an in-flight transfer.
        }
      };
      if (command === 'pickAttachment') {
        const { conversationId, scope } = args ?? {};
        if (api.pendingAttachment(conversationId, scope)) return { ok: true, data: { pending: true } };
        if (api.pending(args)) throw new DesktopError('RETRY_PREVIOUS_MESSAGE');
        pickedAttachment = undefined;
        const picked = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'], title: '选择图片、视频或单个文件' });
        if (picked.canceled) return { ok: true, data: null };
        const paths = picked.filePaths;
        if (!paths.length || paths.length > albumLimit || (paths.length > 1 && paths.some(name => !mediaType(name)))) {
          throw new DesktopError('MEDIA_SELECTION_INVALID');
        }
        const files = [];
        for (const filename of paths) {
          if ((await stat(filename)).size > maxAttachmentSize) throw new DesktopError('PAYLOAD_TOO_LARGE');
          const type = mediaType(filename);
          const thumb = type?.startsWith('image/') ? await nativeImage.createThumbnailFromPath?.(filename, { width: 320, height: 320 })
            .catch(() => undefined) : undefined;
          const thumbnail = thumb && !thumb.isEmpty() ? 'data:image/jpeg;base64,' + thumb.toJPEG(80).toString('base64') : undefined;
          files.push({ filename, type, thumbnail, previewPath: type && !thumbnail ? '/picked-media/' + randomUUID() : undefined });
        }
        const token = randomUUID();
        pickedAttachment = { conversationId, scope, token, files, uploaded: new Map() };
        return { ok: true, data: { token, files: files.map((file, index) => ({
          index, name: basename(file.filename), type: file.type,
          url: file.thumbnail ?? (file.previewPath && 'blackhole://desktop' + file.previewPath),
        })) } };
      }
      if (command === 'discardPickedAttachment') {
        if (pickedAttachment?.token === args) pickedAttachment = undefined;
        return { ok: true };
      }
      if (command === 'sendAttachment') {
        const { conversationId, token, items, caption, encryptionMode, replyTo, topicId, scope } = args ?? {};
        const emit = progress('upload', conversationId);
        if (api.pendingAttachment(conversationId, scope)) {
          return { ok: true, data: await api.sendAttachment(conversationId, undefined, emit, undefined, encryptionMode, replyTo, topicId, scope) };
        }
        const picked = pickedAttachment;
        if (!picked || picked.conversationId !== conversationId || picked.scope !== scope || picked.token !== token) {
          throw new DesktopError('REQUEST_INVALID');
        }
        if (!Array.isArray(items) || !items.length || items.length > albumLimit ||
            new Set(items.map(item => item.index)).size !== items.length) throw new DesktopError('MEDIA_SELECTION_INVALID');
        const files = items.map(({ index, poster }) => {
          if (!Number.isInteger(index) || !picked.files[index]) throw new DesktopError('REQUEST_INVALID');
          return { filename: picked.files[index].filename, poster };
        });
        const data = await api.sendAttachment(conversationId, files, emit, undefined, encryptionMode,
          replyTo, topicId, scope, undefined, caption, picked.uploaded, picked.token);
        if (pickedAttachment === picked) pickedAttachment = undefined;
        return { ok: true, data };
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
      if (command === 'previewAttachment' && typeof args === 'string') {
        return { ok: true, data: await api.previewAttachment(args, progress('preview')) };
      }
      if (command === 'thumbnailAttachment') {
        const preview = await api.previewAttachment(args, undefined, true);
        if (preview.type.startsWith('image/') && preview.bytes.length > 512000) {
          const image = nativeImage.createFromBuffer(preview.bytes);
          if (image.isEmpty()) throw new DesktopError('ATTACHMENT_NOT_READY');
          const { width, height } = image.getSize();
          const thumb = image.resize(width >= height ? { width: Math.min(320, width) } : { height: Math.min(320, height) });
          return { ok: true, data: { name: preview.name, type: 'image/jpeg', bytes: thumb.toJPEG(74) } };
        }
        return { ok: true, data: preview };
      }
      if (command === 'loadInlineVideo' || command === 'previewAttachment') {
        const { id, requestId } = args ?? {};
        if (!Number.isSafeInteger(requestId) || mediaTransfers.has(requestId)) throw new DesktopError('REQUEST_INVALID');
        const controller = new AbortController();
        mediaTransfers.set(requestId, controller);
        try {
          const inline = command === 'loadInlineVideo';
          const emit = inline ? undefined : progress('preview', id, requestId);
          return { ok: true, data: await api.previewAttachment(id, emit, inline, controller.signal) };
        } finally {
          if (mediaTransfers.get(requestId) === controller) mediaTransfers.delete(requestId);
        }
      }
      if (command === 'cancelInlineVideo' || command === 'cancelMediaLoad') {
        mediaTransfers.get(args)?.abort();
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
        accountDisabledNotice = false;
        stopSessionActivity();
      }
      if (command === 'startRealtime') {
        try { api.realtimeCredentials(); }
        catch (error) { if (error.code !== 'NETWORK_UNAVAILABLE') throw error; }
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
      return { ok: false, error: error.code, retryAfter: error.retryAfter, instanceId: error.instanceId };
    }
  }
  createWindow();
  window.once('closed', () => {
    realtime.stop();
    api?.stopEncryption();
    ringNotice?.close();
    browserSession.protocol.unhandle('blackhole');
    browserSession.setPermissionRequestHandler(null);
    browserSession.setPermissionCheckHandler(null);
  });
  return window;
}

module.exports = { createServerWindow };
