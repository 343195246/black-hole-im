const { createHash, createPublicKey, hkdfSync, randomBytes, randomUUID, sign } = require('node:crypto');
const { readFile, stat, writeFile } = require('node:fs/promises');
const { marker, albumMarker, albumLimit, maxAttachmentSize, pack, unpack, parseAttachment, parseAlbum, mediaType, canPreview, canLoadInline,
  videoChunkSize, tagSize, ciphertextSize, unpackChunk, voiceWaveform } = require('./attachments.cjs');

const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ids = /^[A-Za-z0-9_-]{1,128}$/;
const sequence = /^\d{1,19}$/;
const phoneNumber = /^\+[1-9][0-9]{1,14}$/;

const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function traceRoute(path) {
  return path.split('?', 1)[0]
    .replace(/^(\/v1\/groups\/[^/]+\/members\/)[^/]+/, '$1:id')
    .replace(
      /^(\/v1\/(?:calls|devices|conversations|contacts|blocks|messages|friend-requests|groups|group-invites|room-links|reports|media\/uploads|media\/attachments)\/)[^/]+/,
      '$1:id',
    );
}

class DesktopError extends Error {
  constructor(code, status = 0, retryAfter) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function endpoint(value, fixtures) {
  const url = new URL(value);
  const local = loopback.has(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && fixtures)) ||
      (fixtures && !local)) throw new DesktopError('INVALID_ENDPOINT');
  return url.origin;
}

function id(value) {
  if (typeof value !== 'string' || !ids.test(value)) throw new DesktopError('REQUEST_INVALID');
  return value;
}

function text(value, min, max) {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new DesktopError('REQUEST_INVALID');
  }
  return value;
}

function validPassword(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 128 || [...value].length < 6) {
    throw new DesktopError('REQUEST_INVALID');
  }
  return value;
}

function transferProgress(callback, type, size) {
  let last;
  const kind = type === 'audio/wav' ? 'voice' : type?.startsWith('video/') ? 'video' : type?.startsWith('image/') ? 'image' : 'file';
  return (loaded, phase = 'transfer') => {
    const percent = phase === 'transfer' ? Math.min(100, Math.floor(loaded * 100 / size)) : null;
    if (phase === 'transfer' && percent === last) return;
    last = percent;
    callback?.({ kind, percent, phase });
  };
}

async function* uploadChunks(bytes, progress) {
  for (let start = 0; start < bytes.length; start += 65536) {
    const chunk = bytes.subarray(start, start + 65536);
    yield chunk;
    progress(start + chunk.length);
  }
}

class DesktopApi {
  #origin;
  #instanceId;
  #accessKey;
  #requiresKey = false;
  #verified = false;
  #storageScope;
  #mlsFactory;
  #mls;
  #mlsOpening;
  #mlsGeneration = 0;
  #serverMls = false;
  #fixtures;
  #deviceStore;
  #localState;
  #cache;
  #cacheEpoch = 0;
  #cacheDisabled = false;
  #trace;
  #onAccountDisabled;
  #loginPhone;
  #session;
  #sessionGeneration = 0;
  #refreshing;
  #sending = new Set();
  #pending = new Map();
  #local = new Map();
  #attachments = new Map();
  #videoChunks = new Map();

  constructor({ url, fixtures, instanceId, accessKey, legacyStorage = false, deviceStore, localState, cache, trace, mlsFactory, onAccountDisabled }) {
    this.#origin = endpoint(url, fixtures);
    this.#instanceId = instanceId;
    this.#accessKey = accessKey;
    this.#storageScope = instanceId && !legacyStorage ? this.#origin + '|' + instanceId : this.#origin;
    this.#fixtures = fixtures;
    this.#deviceStore = deviceStore;
    this.#localState = localState;
    this.#cache = cache;
    this.#trace = trace;
    this.#onAccountDisabled = onAccountDisabled;
    this.#mlsFactory = mlsFactory;
  }

  async #request(path, { method = 'GET', body, auth = false, retry = true, includeKey, pin, withServerTime = false } = {}) {
    if (this.#instanceId && (auth || body !== undefined) && !this.#verified) await this.instance();
    const headers = { Accept: 'application/json', ...this.#instanceHeaders(includeKey, pin) };
    const session = this.#session;
    const generation = this.#sessionGeneration;
    if (auth) {
      if (!session) throw new DesktopError('AUTH_REQUIRED', 401);
      headers.Authorization = 'Bearer ' + session.access_token;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    let shape;
    const startedAt = this.#trace ? performance.now() : 0;
    let outcome;
    try {
      response = await fetch(this.#origin + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      if (response.status === 204) return null;
      shape = await response.json();
    } catch {
      this.#verified = false;
      outcome = response ? 'INVALID_RESPONSE' : 'NETWORK_UNAVAILABLE';
      throw new DesktopError('NETWORK_UNAVAILABLE');
    } finally {
      if (this.#trace) this.#trace({
        method, route: traceRoute(path), status: response?.status,
        elapsedMs: Math.round(performance.now() - startedAt), outcome,
      });
    }
    if (!response.ok) {
      const missingRoute = response.status === 404 && shape?.statusCode === 404 && shape.message === 'Cannot ' + method + ' ' + path;
      const code = missingRoute ? 'ROUTE_NOT_FOUND' : shape?.error?.code;
      if (auth && response.status === 403 && code === 'ACCOUNT_DISABLED' && generation === this.#sessionGeneration) {
        this.disableSession();
      }
      if (code === 'INSTANCE_CHANGED') this.#verified = false;
      if (auth && retry && response.status === 401 && code === 'TOKEN_EXPIRED') {
        if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED', 401);
        if (this.#session === session) await this.#refresh(session);
        if (generation !== this.#sessionGeneration || !this.#session) throw new DesktopError('AUTH_REQUIRED', 401);
        return this.#request(path, { method, body, auth, retry: false, includeKey, pin, withServerTime });
      }
      const header = response.status === 429 ? response.headers.get('Retry-After') : null;
      const retryAfter = header && /^[0-9]+$/.test(header) ? Number(header) : undefined;
      const error = new DesktopError(typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : 'REQUEST_FAILED',
        response.status, Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
      if (code === 'INSTANCE_KEY_REQUIRED') {
        if (includeKey !== false) this.#verified = false;
        const advertised = response.headers.get('X-IM-Instance');
        if (uuidPattern.test(advertised)) error.instanceId = advertised;
      }
      throw error;
    }
    if (auth && generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED', 401);
    return withServerTime ? { ...shape.data, server_time: response.headers.get('date') } : shape.data;
  }

  get requiresAccessKey() { return this.#requiresKey; }

  #instanceHeaders(includeKey = this.#requiresKey && this.#verified, pin = this.#instanceId) {
    const headers = pin ? { 'X-IM-Instance': pin } : {};
    if (includeKey) {
      const key = this.#accessKey?.();
      if (!this.#origin.startsWith('https://') || !keyPattern.test(key ?? '')) throw new DesktopError('INSTANCE_KEY_REQUIRED');
      headers['X-IM-Access-Key'] = key;
    }
    return headers;
  }

  async #deviceEndpoint() {
    if (!this.#fixtures) {
      const instance = await this.instance();
      if (!this.#instanceId || instance.device_proof !== 'ED25519_V1') throw new DesktopError('CRYPTO_NOT_CONFIGURED');
      return instance;
    }
    const health = await this.#request('/healthz');
    if (health?.fixture_mode !== true) throw new DesktopError('FIXTURE_SERVER_REQUIRED');
    return health;
  }

  #deviceKey(phone) {
    return createHash('sha256').update(this.#storageScope + '|' + phone).digest('hex');
  }

  async #signer(deviceId, create = false) {
    const privateKey = await this.#deviceStore.signer(this.#deviceKey(deviceId), create);
    const publicBytes = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
    const identity = Buffer.concat([Buffer.from('BHDP1'), publicBytes]);
    return { privateKey, identity, fingerprint: createHash('sha256').update(identity).digest('hex') };
  }

  async #proof(purpose, deviceId, binding = [], signerId = deviceId) {
    const challenge = await this.#request('/v1/auth/device-challenges', {
      method: 'POST', body: { purpose, device_id: deviceId },
    });
    if (this.#fixtures) return { challenge_id: challenge.challenge_id, payload: challenge.nonce };
    const signer = await this.#signer(signerId);
    const data = JSON.stringify(['blackhole-device-proof-v1', challenge.app_id, purpose,
      challenge.challenge_id, signerId, deviceId, ...binding, challenge.nonce]);
    return { challenge_id: challenge.challenge_id, payload: Buffer.concat([
      Buffer.from(challenge.nonce, 'base64'), sign(null, Buffer.from(data), signer.privateKey),
    ]).toString('base64') };
  }

  #sessionView() {
    return this.#session ? { device_id: this.#session.device_id, device_status: this.#session.device_status,
      ...(!this.#fixtures && { signed_devices: true, mls: this.#serverMls }) } : null;
  }

  async #refresh(session) {
    if (!this.#refreshing) {
      const generation = this.#sessionGeneration;
      const refreshing = (async () => {
        const refreshed = await this.#request('/v1/auth/refresh', {
          method: 'POST', body: {
            refresh_token: session.refresh_token,
            device_proof: await this.#proof('REFRESH', session.device_id),
          },
        });
        if (this.#session === session) {
          this.#session = refreshed;
          this.#saveSession();
        }
      })().catch(error => {
        if (error.status === 403 && error.code === 'ACCOUNT_DISABLED' && generation === this.#sessionGeneration) {
          this.disableSession();
        }
        throw error;
      }).finally(() => { if (this.#refreshing === refreshing) this.#refreshing = undefined; });
      this.#refreshing = refreshing;
    }
    await this.#refreshing;
  }

  async mode() {
    try {
      const signedDevices = !this.#fixtures && (await this.#deviceEndpoint()).device_proof === 'ED25519_V1';
      const health = await this.#request('/healthz');
      const fixtures = this.#fixtures && health?.fixture_mode === true;
      return { fixtures, signedDevices, mls: this.#serverMls, connected: true };
    } catch (error) {
      return { fixtures: false, connected: false, accessKeyRequired: error.code === 'INSTANCE_KEY_REQUIRED' };
    }
  }

  async instance() {
    let instance;
    try {
      instance = await this.#request('/v1/instance', { includeKey: false });
      this.#requiresKey = false;
    } catch (error) {
      if (error.code !== 'INSTANCE_KEY_REQUIRED') throw error;
      if (this.#instanceId && this.#instanceId !== error.instanceId) {
        this.#verified = false;
        throw new DesktopError('INSTANCE_CHANGED');
      }
      if (!uuidPattern.test(error.instanceId ?? '') || !this.#accessKey?.()) throw error;
      instance = await this.#request('/v1/instance', { includeKey: true, pin: error.instanceId });
      if (instance?.instance_id !== error.instanceId) throw new DesktopError('INSTANCE_CHANGED');
      this.#requiresKey = true;
    }
    if (this.#instanceId && instance?.instance_id !== this.#instanceId) {
      this.#verified = false;
      throw new DesktopError('INSTANCE_CHANGED');
    }
    this.#verified = true;
    this.#serverMls = !this.#fixtures && instance?.encryption_protocols?.includes('MLS_1') === true;
    return instance;
  }

  async #encryptionClient() {
    if (!this.#serverMls || !this.#mlsFactory) throw new DesktopError('MLS_WORKER_UNAVAILABLE');
    if (this.#session?.device_status !== 'ACTIVE') throw new DesktopError('DEVICE_NOT_VERIFIED');
    if (this.#mls) return this.#mls;
    if (this.#mlsOpening) return this.#mlsOpening;
    const deviceId = this.#session.device_id;
    const generation = this.#sessionGeneration;
    const workerGeneration = this.#mlsGeneration;
    const current = () => generation === this.#sessionGeneration && workerGeneration === this.#mlsGeneration && !this.#cacheDisabled;
    const open = (async () => {
      const userId = id((await this.profile()).user_id);
      const signer = await this.#signer(deviceId);
      const key = signer.privateKey.export({ format: 'jwk' });
      const seed = Buffer.from(key.d, 'base64url');
      const scope = this.#storageScope + '|' + userId + '|' + deviceId;
      if (!current()) throw new DesktopError('AUTH_REQUIRED');
      const worker = await this.#mlsFactory(createHash('sha256').update(scope).digest('hex'), {
        instanceId: this.#instanceId, userId, deviceId, signingSeed: seed.toString('base64'),
        signingPublicKey: Buffer.from(key.x, 'base64url').toString('base64'),
        storageKey: Buffer.from(hkdfSync('sha256', seed, Buffer.from(scope), Buffer.from('blackhole-mls-storage-v1'), 32)).toString('base64'),
      }, (method, path, body) => {
        if (!current()) throw new DesktopError('AUTH_REQUIRED');
        if (!['GET', 'POST', 'PUT'].includes(method) || !/^\/v1\/(keys\/|conversations\/[\w-]+\/mls(?:\/|\?|$))/.test(path) ||
          new URL(path, this.#origin).pathname !== path.split('?')[0]) throw new DesktopError('REQUEST_INVALID');
        return this.#request(path, { method, body: body ?? undefined, auth: true });
      });
      if (!current()) { worker.stop(); throw new DesktopError('AUTH_REQUIRED'); }
      this.#mls = worker;
      return worker;
    })();
    this.#mlsOpening = open;
    try { return await open; }
    finally { if (this.#mlsOpening === open) this.#mlsOpening = undefined; }
  }

  stopEncryption() {
    this.#mlsGeneration++;
    this.#mls?.stop();
    this.#mls = this.#mlsOpening = undefined;
  }

  async #mlsRun(op, args) {
    const worker = await this.#encryptionClient();
    try { return await worker.run(op, args); }
    catch (error) {
      if (error.code === 'MLS_WORKER_UNAVAILABLE' && this.#mls === worker) this.stopEncryption();
      throw error;
    }
  }

  replenishKeys() {
    return this.#mlsRun('replenish', {});
  }

  async deviceFingerprint() {
    if (this.#fixtures || !this.#session) throw new DesktopError('AUTH_REQUIRED');
    return (await this.#signer(this.#session.device_id)).fingerprint;
  }

  unverifiedDevices(conversationId) {
    return this.#mlsRun('unverified', { conversationId: id(conversationId) });
  }

  async trustDevices({ conversationId, reviewed }) {
    const conversation = id(conversationId);
    if (!Array.isArray(reviewed) || reviewed.some(d => !d || !ids.test(d.deviceId) || !ids.test(d.userId) ||
      !/^[a-f0-9]{64}$/.test(d.fingerprint))) throw new DesktopError('REQUEST_INVALID');
    await this.#mlsRun('trust', { conversationId: conversation, reviewed });
    await this.#mlsRun('prepare', { conversationId: conversation });
  }

  requestSms(input) {
    const { phone, inviteCode } = typeof input === 'string' ? { phone: input } : input ?? {};
    if (typeof phone !== 'string' || !phoneNumber.test(phone)) throw new DesktopError('REQUEST_INVALID');
    const body = { phone_number: phone };
    if (inviteCode) body.invite_code = text(inviteCode, 1, 128);
    return this.#request('/v1/auth/sms-verifications', { method: 'POST', body });
  }

  register({ verificationId, code, username, password }) {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code) ||
        typeof username !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{2,31}$/.test(username)) {
      throw new DesktopError('REQUEST_INVALID');
    }
    return this.#request('/v1/auth/register', { method: 'POST', body: {
      verification_id: id(verificationId), verification_code: code, username,
      password: validPassword(password),
    } });
  }

  async requestRecoveryEmail(email) {
    await this.#deviceEndpoint();
    return this.#request('/v1/auth/recovery-email/verifications', {
      method: 'POST', auth: true, body: { email: text(email, 3, 254) },
    });
  }

  async bindRecoveryEmail({ verificationId, code }) {
    await this.#deviceEndpoint();
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/auth/recovery-email', {
      method: 'PUT', auth: true, body: {
        verification_id: id(verificationId), verification_code: code,
        device_proof: await this.#proof('MANAGE_RECOVERY', id(this.#session?.device_id)),
      },
    });
  }

  async issueRecoveryCode() {
    await this.#deviceEndpoint();
    return this.#request('/v1/auth/recovery-codes', {
      method: 'POST', auth: true,
      body: { device_proof: await this.#proof('MANAGE_RECOVERY', id(this.#session?.device_id)) },
    });
  }

  async requestPasswordReset(phone) {
    await this.#deviceEndpoint();
    if (typeof phone !== 'string' || !phoneNumber.test(phone)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/auth/password-resets', { method: 'POST', body: { username_or_phone: phone } });
  }

  async confirmPasswordReset({ verificationId, code, password }) {
    await this.#deviceEndpoint();
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/auth/password-resets/confirm', {
      method: 'POST', body: {
        verification_id: id(verificationId), verification_code: code, new_password: validPassword(password),
      },
    });
  }

  async login({ phone, password }) {
    if (this.#session) throw new DesktopError('SESSION_ALREADY_ACTIVE');
    if (typeof phone !== 'string' || !phoneNumber.test(phone)) throw new DesktopError('REQUEST_INVALID');
    const body = { username_or_phone: phone, password: validPassword(password), device_name: 'Electron Windows' };
    const development = (await this.#deviceEndpoint()).fixture_profile === 'development';
    const stored = await this.#deviceStore.get(this.#deviceKey(phone));
    if (stored) {
      body.device_id = id(stored);
      body.device_proof = await this.#proof('LOGIN', body.device_id);
    }
    const session = await this.#request('/v1/auth/login', { method: 'POST', body });
    try {
      this.#pending = new Map(await this.#localState?.load(this.#localStateKey(session)) ?? []);
    } catch {
      throw new DesktopError('LOCAL_OUTBOX_UNAVAILABLE');
    }
    this.#session = session;
    this.#cacheDisabled = false;
    this.#sessionGeneration++;
    this.#loginPhone = phone;
    this.#saveSession();
    if (development) return { ...this.#sessionView(), fixture_profile: 'development' };
    return this.#sessionView();
  }

  async activate() {
    if (!this.#session) throw new DesktopError('AUTH_REQUIRED', 401);
    if (this.#session.device_status === 'ACTIVE') return this.#sessionView();
    const generation = this.#sessionGeneration;
    const deviceId = id(this.#session.device_id);
    const phone = this.#loginPhone;
    await this.#deviceEndpoint();
    const signer = this.#fixtures ? null : await this.#signer(deviceId, true);
    const proof = await this.#proof('REGISTER_DEVICE', deviceId, signer ? [signer.fingerprint] : []);
    if (generation !== this.#sessionGeneration || this.#cacheDisabled) throw new DesktopError('AUTH_REQUIRED', 401);
    const verification = await this.#request('/v1/devices/' + deviceId + '/verification', { method: 'PUT', auth: true, body: {
      public_identity: (signer?.identity ?? randomBytes(32)).toString('base64'),
      device_proof: proof,
    } });
    if (generation !== this.#sessionGeneration || this.#cacheDisabled) throw new DesktopError('AUTH_REQUIRED', 401);
    await this.#deviceStore.set(this.#deviceKey(phone), deviceId);
    if (generation !== this.#sessionGeneration || this.#cacheDisabled) throw new DesktopError('AUTH_REQUIRED', 401);
    this.#session.device_status = verification.status;
    this.#saveSession();
    return { ...this.#sessionView(), verification_id: verification.verification_id, expires_at: verification.expires_at,
      ...(signer && { fingerprint: signer.fingerprint }) };
  }

  async verification() {
    const generation = this.#sessionGeneration;
    const deviceId = id(this.#session?.device_id);
    const verification = await this.#request('/v1/devices/' + deviceId + '/verification', { auth: true });
    if (generation !== this.#sessionGeneration || this.#cacheDisabled) throw new DesktopError('AUTH_REQUIRED', 401);
    this.#session.device_status = verification.status;
    this.#saveSession();
    return { ...this.#sessionView(), verification_id: verification.verification_id, expires_at: verification.expires_at,
      ...(!this.#fixtures && verification.verification_id && { fingerprint: (await this.#signer(deviceId)).fingerprint }) };
  }

  async approve({ deviceId, verificationId, fingerprint }) {
    const target = id(deviceId);
    const verification = id(verificationId);
    const generation = this.#sessionGeneration;
    await this.#deviceEndpoint();
    if (!this.#fixtures && !/^[a-f0-9]{64}$/.test(fingerprint)) throw new DesktopError('REQUEST_INVALID');
    const proof = await this.#proof('APPROVE_DEVICE', target, [verification, fingerprint], this.#session.device_id);
    if (generation !== this.#sessionGeneration || this.#cacheDisabled) throw new DesktopError('AUTH_REQUIRED', 401);
    return this.#request('/v1/devices/' + target + '/verify', { method: 'POST', auth: true, body: {
      verification_id: verification,
      approval_proof: proof,
    } });
  }

  async logout() {
    this.clearCachedSession();
    try {
      if (this.#session) await this.#request('/v1/auth/logout', { method: 'POST', auth: true });
    } finally {
      this.#forgetSession();
    }
  }

  disableSession() {
    if (!this.#session || this.#cacheDisabled) return;
    this.clearCachedSession();
    this.#forgetSession();
    this.#onAccountDisabled?.();
  }

  #forgetSession() {
    this.#sessionGeneration++;
    this.#refreshing = undefined;
    this.#session = this.#loginPhone = undefined;
    this.#pending.clear();
    this.#local.clear();
    this.#attachments.clear();
    this.#videoChunks.clear();
  }

  #saveSession() {
    if (this.#cacheDisabled || this.#session?.device_status !== 'ACTIVE') return;
    this.#cacheAccess(cache => cache.saveSession(this.#storageScope, {
      session: this.#session, phone: this.#loginPhone, mls: this.#serverMls,
    }));
  }

  async restoreSession() {
    if (this.#session) return this.#sessionView();
    const saved = this.#cacheAccess(cache => cache.session(this.#storageScope));
    if (saved?.session.device_status !== 'ACTIVE') return null;
    if (this.#instanceId) {
      try { await this.instance(); }
      catch (error) {
        if (error.code !== 'NETWORK_UNAVAILABLE') throw error;
        this.#serverMls = !this.#fixtures && saved.mls === true;
      }
    }
    this.#pending = new Map(await this.#localState?.load(this.#localStateKey(saved.session)).catch(() => []) ?? []);
    this.#session = saved.session;
    this.#cacheDisabled = false;
    this.#loginPhone = saved.phone;
    this.#sessionGeneration++;
    return this.#sessionView();
  }

  clearCachedSession() {
    this.stopEncryption();
    const owner = this.#session?.device_id && this.#localStateKey(this.#session);
    this.#cacheEpoch++;
    this.#cacheDisabled = true;
    this.#cacheAccess(cache => {
      cache.saveSession(this.#storageScope, null);
      if (owner) cache.clear(owner);
    });
  }

  #cacheAccess(work) {
    try {
      if (this.#cache) return work(this.#cache);
    } catch {
      // A disposable cache must not block online requests.
    }
  }

  #cacheForSession(work) {
    if (this.#cacheDisabled || this.#session?.device_status !== 'ACTIVE') return;
    const owner = this.#localStateKey(this.#session);
    return this.#cacheAccess(cache => work(cache, owner));
  }

  cachedConversations() {
    return this.#cacheForSession((cache, owner) => cache.conversations(owner));
  }

  rememberConversations(page) {
    for (const item of page.items) if (item.banned) this.#forgetMedia(item.conversation_id);
    this.#cacheForSession((cache, owner) => cache.saveConversations(owner, page));
  }

  #banRoom(room) {
    this.#cacheEpoch++;
    const id = this.#cacheForSession((cache, owner) => cache.banRoom(owner, room));
    if (room.conversationId || id) this.#forgetMedia(room.conversationId ?? id);
  }

  cachedHistory({ conversationId, topicId, replyTo }) {
    if (topicId || replyTo) return null;
    const page = this.#cacheForSession((cache, owner) => cache.history(owner, id(conversationId)));
    if (!page) return null;
    return { ...page, items: page.items.map(({ cached_attachment, cached_attachments, ...row }) => {
      if (cached_attachment) this.#attachments.set(cached_attachment.id, cached_attachment);
      for (const entry of cached_attachments ?? []) this.#attachments.set(entry.id, entry);
      const item = row.fixture_attachment;
      if (item && !item.preview && canPreview(item.type, item.size)) {
        return { ...row, fixture_attachment: { ...item, preview: true } };
      }
      return row;
    }) };
  }

  #forgetMedia(conversation, message) {
    const prefix = conversation + '|' + (message ? message + '|' : '');
    for (const [id, entry] of this.#attachments) {
      if (entry.cacheKey?.startsWith(prefix)) {
        this.#attachments.delete(id);
        for (const key of this.#videoChunks.keys()) if (key.startsWith(id + ':')) this.#videoChunks.delete(key);
      }
    }
  }

  #cacheMessage(row) {
    if (row.fixture_album) return { ...row,
      cached_attachments: row.fixture_album.map(item => this.#attachments.get(item.id)).filter(Boolean) };
    const attachment = row.fixture_attachment && this.#attachments.get(row.fixture_attachment.id);
    return { ...row, ...(attachment && { cached_attachment: attachment }) };
  }

  clearMediaCache() {
    this.#cacheEpoch++;
    this.#videoChunks.clear();
    this.#cacheForSession((cache, owner) => cache.clearMedia(owner));
  }

  invalidateCachedHistory() {
    this.#cacheEpoch++;
    this.#cacheForSession((cache, owner) => cache.reset(owner));
  }

  async list(section) {
    const paths = {
      conversations: '/v1/conversations', contacts: '/v1/contacts',
      inbox: '/v1/friend-requests?direction=INBOUND', outgoing: '/v1/friend-requests?direction=OUTBOUND&state=PENDING',
      devices: '/v1/devices',
      blocks: '/v1/blocks',
    };
    if (typeof section === 'object' && ['conversations', 'contacts', 'blocks', 'inbox', 'outgoing', 'devices'].includes(section?.kind) &&
        typeof section.pageToken === 'string' && section.pageToken.length <= 4096) {
      const path = paths[section.kind];
      return this.#request(path + (path.includes('?') ? '&' : '?') +
        'page_token=' + encodeURIComponent(section.pageToken), { auth: true });
    }
    if (!Object.hasOwn(paths, section)) throw new DesktopError('REQUEST_INVALID');
    const generation = this.#sessionGeneration;
    const epoch = this.#cacheEpoch;
    const page = await this.#request(paths[section], { auth: true });
    if (generation === this.#sessionGeneration && epoch === this.#cacheEpoch) {
      if (section === 'contacts') this.#cacheForSession((cache, owner) => cache.saveContacts(owner, page.items));
      if (section === 'conversations') this.rememberConversations(page);
    }
    return page;
  }

  search(query) {
    return this.#request('/v1/users/search?q=' + encodeURIComponent(text(query, 1, 128)), { auth: true });
  }

  async profile(userId) {
    const epoch = this.#cacheEpoch;
    const key = userId ? id(userId) : 'me';
    try {
      const profile = await this.#request(userId ? '/v1/users/' + key + '/profile' : '/v1/users/me', { auth: true });
      if (epoch === this.#cacheEpoch) this.#cacheForSession((cache, owner) => cache.saveProfile(owner, key, profile));
      return profile;
    } catch (error) {
      if (epoch === this.#cacheEpoch && error.code === 'NETWORK_UNAVAILABLE') {
        const profile = this.#cacheForSession((cache, owner) => cache.profile(owner, key));
        if (profile) return profile;
      } else if (epoch === this.#cacheEpoch && error.status === 404) {
        this.#cacheForSession((cache, owner) => cache.removeProfile(owner, key));
      }
      throw error;
    }
  }

  calls({ operation, conversation, call, action, user, request, mode, page } = {}) {
    switch (operation) {
      case 'active': return this.#request(conversation ? '/v1/conversations/' + id(conversation) + '/calls/active' : '/v1/calls/active',
        { auth: true, withServerTime: true });
      case 'history': return this.#request('/v1/calls' + (page ? '?page_token=' + encodeURIComponent(page) : ''), { auth: true });
      case 'view': return this.#request('/v1/calls/' + id(call), { auth: true });
      case 'start': return this.#request('/v1/conversations/' + id(conversation) + '/calls', {
        method: 'POST', auth: true, body: { client_request_id: id(request), media_mode: mode },
      });
      case 'action': return this.#request('/v1/calls/' + id(call) + '/actions', {
        method: 'POST', auth: true, body: { client_request_id: id(request), action, ...(user && { user_id: id(user) }) },
      });
      case 'token': return this.#request('/v1/calls/' + id(call) + '/media-token', { method: 'POST', auth: true });
      default: throw new DesktopError('REQUEST_INVALID');
    }
  }

  async updateProfile(body) {
    const epoch = this.#cacheEpoch;
    const profile = await this.#request('/v1/users/me', { method: 'PATCH', auth: true, body });
    if (epoch === this.#cacheEpoch) this.#cacheForSession((cache, owner) => cache.saveProfile(owner, 'me', profile));
    return profile;
  }

  removeContact(userId) {
    return this.#request('/v1/contacts/' + id(userId), { method: 'DELETE', auth: true });
  }

  blockContact(userId) {
    return this.#request('/v1/blocks/' + id(userId), { method: 'PUT', auth: true });
  }

  unblockContact(userId) {
    return this.#request('/v1/blocks/' + id(userId), { method: 'DELETE', auth: true });
  }

  conversationSettings({ conversationId, field, value }) {
    if (!['pinned', 'muted'].includes(field) || typeof value !== 'boolean') throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/conversations/' + id(conversationId) + '/settings',
      { method: 'PATCH', auth: true, body: { [field]: value } });
  }

  recallMessage(args) {
    return this.#removeMessage(args, true);
  }

  deleteMessageView(args) {
    return this.#removeMessage(args, false);
  }

  async #removeMessage(args, recall) {
    const messageId = id(typeof args === 'string' ? args : args?.messageId);
    const conversation = typeof args === 'object' && id(args.conversationId);
    const generation = this.#sessionGeneration;
    const result = await this.#request('/v1/messages/' + messageId + (recall ? '/recall' : '/view'),
      { method: recall ? 'POST' : 'DELETE', auth: true });
    if (conversation && generation === this.#sessionGeneration) {
      this.#cacheEpoch++;
      this.#forgetMedia(conversation, messageId);
      this.#cacheForSession((cache, owner) => cache.removeMessage(owner, conversation, messageId, recall));
    }
    return result;
  }

  createGroup({ name, description, type, encryptionMode }) {
    return this.#request('/v1/groups', {
      method: 'POST', auth: true, body: { name: text(name, 1, 160), description: text(description, 0, 1000),
        ...(type && { type }), ...(encryptionMode && { encryption_mode: encryptionMode }),
        ...(encryptionMode === 'E2EE' && this.#serverMls && { crypto_protocol: 'MLS_1' }) },
    });
  }

  async room({ operation, target, body, query }) {
    const group = () => '/v1/groups/' + id(target);
    const link = () => {
      if (typeof target !== 'string') throw new DesktopError('REQUEST_INVALID');
      if (!target.includes('://')) return '/v1/room-links/' + id(target);
      const match = /^blackhole:\/\/invite\/([\w-]{32})(?:\?instance=([\da-f-]{36}))?$/i.exec(target);
      if (!match) throw new DesktopError('REQUEST_INVALID');
      if (match[2] && match[2].toLowerCase() !== this.#instanceId?.toLowerCase()) throw new DesktopError('WRONG_INVITE_SERVER');
      return '/v1/room-links/' + match[1];
    };
    if (operation === 'discover' && typeof query === 'string' && query.includes('://')) throw new DesktopError('REQUEST_INVALID');
    const routes = {
      discover: () => ['GET', '/v1/room-directory?q=' + encodeURIComponent(query)],
      preview: () => ['GET', link()], joinLink: () => ['POST', link() + '/join'],
      join: () => ['POST', group() + '/join'], link: () => ['POST', group() + '/links'],
      revoke: () => ['DELETE', group() + '/links'], settings: () => ['PATCH', group() + '/settings'],
      pin: () => ['PUT', group() + '/pin'], edit: () => ['PATCH', '/v1/messages/' + id(target) + '/post'],
      message: () => ['GET', '/v1/messages/' + id(target)],
      discussion: () => ['GET', '/v1/messages/' + id(target) + '/discussion'],
      topics: () => ['GET', group() + '/topics'], topic: () => ['POST', group() + '/topics'],
      requests: () => ['GET', group() + '/requests'],
      decide: () => ['POST', group() + '/requests/' + id(query) + '/decision'],
    };
    if (!Object.hasOwn(routes, operation)) throw new DesktopError('REQUEST_INVALID');
    const [method, path] = routes[operation]();
    const result = await this.#request(path, { method, auth: true, body });
    if (operation === 'link' && this.#instanceId && !this.#fixtures) {
      return { ...result, url: 'blackhole://invite/' + id(result.token) + '?instance=' + this.#instanceId };
    }
    return operation === 'message' ? this.#projectMessage(result) : result;
  }

  async groupDetails(input) {
    const groupId = id(typeof input === 'string' ? input : input?.groupId);
    const conversationId = input?.conversationId && id(input.conversationId);
    const generation = this.#sessionGeneration;
    try {
      const detail = await this.#request('/v1/groups/' + groupId, { auth: true });
      if (generation === this.#sessionGeneration && detail.banned) this.#banRoom({ groupId, conversationId: detail.conversation_id });
      return detail;
    } catch (error) {
      if (generation === this.#sessionGeneration && error.code === 'ROOM_BANNED') this.#banRoom({ groupId, conversationId });
      throw error;
    }
  }

  listGroups({ pageToken } = {}) {
    return this.#request('/v1/conversations' + (pageToken
      ? '?page_token=' + encodeURIComponent(text(pageToken, 1, 4096)) : ''), { auth: true });
  }

  groupMembers({ groupId, pageToken }) {
    return this.#request('/v1/groups/' + id(groupId) + '/members' +
      (pageToken ? '?page_token=' + encodeURIComponent(text(pageToken, 1, 4096)) : ''), { auth: true });
  }

  groupInvites(pageToken) {
    return this.#request('/v1/group-invites' +
      (pageToken ? '?page_token=' + encodeURIComponent(text(pageToken, 1, 4096)) : ''), { auth: true });
  }

  inviteGroupMember({ groupId, userId }) {
    return this.#request('/v1/groups/' + id(groupId) + '/members', {
      method: 'POST', auth: true, body: { user_id: id(userId) },
    });
  }

  decideGroupInvite({ inviteId, decision }) {
    if (!['ACCEPT', 'REJECT', 'CANCEL'].includes(decision)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/group-invites/' + id(inviteId) + '/decision', {
      method: 'POST', auth: true, body: { decision },
    });
  }

  async removeGroupMember({ groupId, userId, leavingConversation }) {
    const generation = this.#sessionGeneration;
    const result = await this.#request('/v1/groups/' + id(groupId) + '/members/' + id(userId), { method: 'DELETE', auth: true });
    if (leavingConversation && generation === this.#sessionGeneration) {
      const room = id(leavingConversation);
      this.#cacheEpoch++;
      this.#forgetMedia(room);
      this.#cacheForSession((cache, owner) => cache.invalidate(owner, room));
    }
    return result;
  }

  setGroupRole({ groupId, userId, role }) {
    if (!['ADMIN', 'MEMBER'].includes(role)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/groups/' + id(groupId) + '/members/' + id(userId) + '/role', {
      method: 'PUT', auth: true, body: { role },
    });
  }

  transferGroup({ groupId, userId }) {
    return this.#request('/v1/groups/' + id(groupId) + '/transfer', {
      method: 'POST', auth: true, body: { new_owner_user_id: id(userId) },
    });
  }

  report({ targetType, targetId, reason, evidence, consent }) {
    if (!['USER', 'GROUP', 'MESSAGE'].includes(targetType) || typeof reason !== 'string' || !reason.trim() ||
        (evidence !== undefined && (typeof evidence !== 'string' || !evidence.trim() || consent !== true))) {
      throw new DesktopError('REQUEST_INVALID');
    }
    const body = { target_type: targetType, target_id: id(targetId), reason: text(reason, 1, 1000) };
    if (evidence !== undefined) Object.assign(body, { evidence_text: text(evidence, 1, 8000), consent: true });
    return this.#request('/v1/reports', { method: 'POST', auth: true, body });
  }

  reportStatus(reportId) {
    return this.#request('/v1/reports/' + id(reportId), { auth: true });
  }

  requestFriend(userId) {
    return this.#request('/v1/friend-requests', { method: 'POST', auth: true, body: { target_user_id: id(userId) } });
  }

  decide({ requestId, decision }) {
    if (!['ACCEPT', 'REJECT', 'CANCEL'].includes(decision)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/friend-requests/' + id(requestId) + '/decision', {
      method: 'POST', auth: true, body: { decision },
    });
  }

  open(input) {
    const { userId, encryptionMode = this.#fixtures ? 'CLOUD' : 'E2EE' } = typeof input === 'string' ? { userId: input } : input ?? {};
    if (!['CLOUD', 'E2EE'].includes(encryptionMode)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/conversations', { method: 'POST', auth: true, body: {
      type: 'DIRECT', peer_user_id: id(userId), encryption_mode: encryptionMode,
      ...(encryptionMode === 'E2EE' && this.#serverMls && { crypto_protocol: 'MLS_1' }),
    } });
  }

  revoke(deviceId) {
    if (deviceId === this.#session?.device_id) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/devices/' + id(deviceId), { method: 'DELETE', auth: true });
  }

  async history({ conversationId, before, topicId, replyTo }) {
    const generation = this.#sessionGeneration;
    const epoch = this.#cacheEpoch;
    const conversation = id(conversationId);
    if (before != null && (typeof before !== 'string' || !sequence.test(before))) throw new DesktopError('REQUEST_INVALID');
    const path = '/v1/conversations/' + conversation + '/messages?limit=50' + (before ? '&before_seq=' + before : '') +
      (topicId ? '&topic_id=' + id(topicId) : '') + (replyTo ? '&reply_to=' + id(replyTo) : '');
    const page = await this.#request(path, { auth: true }).catch(error => {
      if (generation === this.#sessionGeneration && error.code === 'ROOM_BANNED') {
        this.#banRoom({ conversationId: conversation });
      } else if (generation === this.#sessionGeneration && [403, 404].includes(error.status)) {
        this.#cacheEpoch++;
        this.#forgetMedia(conversation);
        this.#cacheForSession((cache, owner) => cache.invalidate(owner, conversation));
      }
      throw error;
    });
    if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
    const items = await Promise.all(page.items.map(row => this.#projectMessage(row, conversation)));
    if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
    if (epoch === this.#cacheEpoch && !before && !topicId && !replyTo &&
        (items.length ? items.every(row => row.encryption_mode === 'CLOUD' || row.encryption_mode === 'E2EE' && row.protocol_version === 2) :
          this.#cacheForSession((cache, owner) => cache.history(owner, conversation)))) {
      this.#cacheForSession((cache, owner) => cache.saveHistory(owner, conversation, { items: items.map(row => this.#cacheMessage(row)) }));
    }
    return { ...page, items };
  }

  async syncPage(cursor) {
    const generation = this.#sessionGeneration;
    const page = await this.#request('/v1/sync?limit=100&cursor=' + encodeURIComponent(cursor), { auth: true });
    if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
    const items = await Promise.all(page.items.map(async item => ['message.receive', 'message.edited'].includes(item.event)
      ? { ...item, data: await this.#projectMessage(item.data) } : item));
    if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
    return { ...page, items };
  }

  syncSnapshot(token) {
    return this.#request('/v1/sync/snapshot?limit=200' +
      (token ? '&page_token=' + encodeURIComponent(token) : ''), { auth: true });
  }

  loadSyncCheckpoint() {
    if (this.#cache) return this.#cacheForSession((cache, owner) => cache.checkpoint(owner));
    return this.#localState?.loadSync(this.#localStateKey(this.#session));
  }

  saveSyncCheckpoint(state, reset = false) {
    if (reset) {
      this.#attachments.clear();
      this.#videoChunks.clear();
    }
    for (const { event, data } of state.events) {
      if (event === 'conversation.updated' && (data.visible === false || (data.conversation ?? data).banned)) this.#forgetMedia(data.conversation_id);
      else if (event === 'message.recall' || event === 'message.view_deleted') this.#forgetMedia(data.conversation_id, data.message_id);
    }
    if (this.#cache) {
      if (reset || state.events.length) this.#cacheEpoch++;
      return this.#cacheForSession((cache, owner) => cache.sync(owner, {
        ...state,
        events: state.events.map(event => ({ ...event, data: this.#cacheMessage(event.data) })),
      }, reset));
    }
    return this.#localState?.saveSync(this.#localStateKey(this.#session), state);
  }

  realtimeCredentials() {
    if (this.#session?.device_status !== 'ACTIVE') throw new DesktopError('AUTH_REQUIRED');
    if (this.#instanceId && !this.#verified) throw new DesktopError('NETWORK_UNAVAILABLE');
    const url = new URL('/v1/ws', this.#origin);
    if (this.#instanceId) url.searchParams.set('instance_id', this.#instanceId);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return { url: url.href, headers: this.#instanceHeaders(), token: this.#session.access_token, device: this.#session.device_id };
  }

  async #projectMessage({ envelope, cloud_content, fixture_text: _remoteText, fixture_attachment: _remoteAttachment,
    fixture_album: _remoteAlbum, cached_attachment: _remoteCache, cached_attachments: _remoteCaches, ...row },
    conversation = row.conversation_id) {
    const generation = this.#sessionGeneration;
    let fixture_text;
    if (row.protocol_version === 2 && row.encryption_mode === 'E2EE' && row.content_state !== 'RECALLED' && this.#serverMls) {
      try {
        fixture_text = await this.#mlsRun('readText', { conversationId: id(conversation), message: row });
        if (typeof fixture_text !== 'string') throw new DesktopError('MLS_INVALID');
      } catch (error) {
        if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
        return { ...row, crypto_error: error.code || 'MLS_INVALID' };
      }
    }
    if ((this.#fixtures || row.encryption_mode === 'CLOUD') && this.#loginPhone !== undefined && row.protocol_version === 1) {
      fixture_text = row.encryption_mode === 'CLOUD' ? cloud_content :
        envelope?.ciphertext ? Buffer.from(envelope.ciphertext, 'base64').toString('utf8') :
        this.#local.get(row.message_id);
      const scope = row.topic_id || row.reply_message_id;
      const draft = [this.#pending.get(this.#draftKey(conversation, scope)), this.#pending.get(conversation)]
        .find(candidate => candidate?.body.client_message_id === row.client_message_id);
      if (draft && (row.is_own && row.encryption_mode === 'CLOUD' || row.sender_device_id === this.#session?.device_id)) {
        fixture_text = draft.text;
        this.#local.set(row.message_id, draft.text);
        await this.#forgetDraft(conversation, draft, this.#session);
        if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
      }
    }
    const album = parseAlbum(fixture_text, row.attachment_ids);
    const attachment = album ? null : parseAttachment(fixture_text, row.attachment_ids);
    const project = attachment => {
      attachment.albumImage = Boolean((album || attachment.thumbnail) && attachment.type?.startsWith('image/'));
      if (row.encryption_mode === 'CLOUD' || row.protocol_version === 2) attachment.cacheKey = [conversation, row.message_id, attachment.id].join('|');
      this.#attachments.set(attachment.id, attachment);
      return {
        id: attachment.id, name: attachment.name, size: attachment.size,
        type: attachment.type, preview: canPreview(attachment.type, attachment.size),
        inline: attachment.albumImage || canLoadInline(attachment.type, attachment.size),
        streaming: attachment.video_chunks === 1,
        ...(attachment.voice_duration_ms ? { voiceDuration: attachment.voice_duration_ms } : {}),
        ...(attachment.voice_waveform ? { waveform: attachment.voice_waveform } : {}),
        ...(attachment.poster ? { poster: attachment.poster } : {}),
        ...(attachment.thumbnail ? { thumbnail: attachment.thumbnail } : {}),
      };
    };
    if (album) return { ...row, fixture_text: album.caption, fixture_album: album.items.map(project) };
    if (attachment) return { ...row, fixture_attachment: project(attachment) };
    return { ...row, fixture_text: fixture_text?.startsWith(marker) || fixture_text?.startsWith(albumMarker) ? '附件详情不可用' : fixture_text };
  }

  markRead({ conversationId, seq }) {
    if (typeof seq !== 'string' || !sequence.test(seq)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/conversations/' + id(conversationId) + '/read-cursor', {
      method: 'PUT', auth: true, body: { read_through_seq: seq },
    });
  }

  pending(args) {
    const draft = this.#pending.get(typeof args === 'string' ? id(args) : this.#draftKey(args.conversationId, args.scope));
    return draft && !draft.attachment ? draft.text : null;
  }

  pendingAttachment(conversationId, scope) {
    return Boolean(this.#pending.get(this.#draftKey(conversationId, scope))?.attachment);
  }

  #blobUrl(value, transfer) {
    const url = new URL(value);
    if (url.origin !== this.#origin || url.username || url.password || url.search || url.hash
      || !url.pathname.startsWith('/v1/media/blob/' + transfer + '/')) throw new DesktopError('REQUEST_FAILED');
    return url;
  }

  async sendAttachment(conversationId, filename, onProgress, poster, encryptionMode = 'E2EE', replyTo, topicId, scope, voice, caption = '', uploaded, clientId) {
    const conversation = id(conversationId);
    if (this.#sending.has(conversation)) throw new DesktopError('SEND_IN_PROGRESS');
    this.#sending.add(conversation);
    try {
      if (!this.#fixtures && encryptionMode !== 'CLOUD' && !this.#serverMls) throw new DesktopError('CRYPTO_NOT_CONFIGURED');
      await this.#deviceEndpoint();
      const pending = this.#pending.get(this.#draftKey(conversation, scope));
      if (pending) {
        if (!pending.attachment || voice && pending.attachmentType !== 'audio/wav') throw new DesktopError('RETRY_PREVIOUS_MESSAGE');
        transferProgress(onProgress, pending.attachmentType, 0)(0, 'confirm');
        return await this.#commitDraft(conversation, pending);
      }
      const files = Array.isArray(filename) ? filename : [{ filename, poster }];
      if (!files.length || files.length > albumLimit ||
          (files.length > 1 && files.some(file => !mediaType(file.filename)))) throw new DesktopError('MEDIA_SELECTION_INVALID');
      if (typeof caption !== 'string' || [...caption].length > 4000) throw new DesktopError('REQUEST_INVALID');
      const items = [];
      const generation = this.#sessionGeneration;
      for (const file of files) {
        const item = uploaded?.get(file.filename) ?? await this.#uploadAttachment(conversation, file.filename, file.poster, voice, onProgress);
        if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
        uploaded?.set(file.filename, item);
        items.push(item);
      }
      const album = files.length > 1 || Boolean(caption && mediaType(files[0].filename));
      const message = album ? albumMarker + JSON.stringify({ caption, items }) : marker + JSON.stringify(items[0]);
      const draft = await this.#createDraft(conversation, message, items.map(item => item.id), items[0].type,
        encryptionMode, replyTo, topicId, scope, clientId);
      return await this.#commitDraft(conversation, draft);
    } finally {
      this.#sending.delete(conversation);
    }
  }

  async #uploadAttachment(conversation, filename, poster, voice, onProgress) {
    const size = voice ? voice.bytes.length : (await stat(filename)).size;
    if (size > maxAttachmentSize) throw new DesktopError('PAYLOAD_TOO_LARGE');
    transferProgress(onProgress, voice ? 'audio/wav' : mediaType(filename), 1)(0, 'prepare');
    const source = voice?.bytes ?? await readFile(filename);
    if (source.length > maxAttachmentSize) throw new DesktopError('PAYLOAD_TOO_LARGE');
    const { bytes, metadata } = pack(source, filename, poster, voice?.duration);
    const progress = transferProgress(onProgress, metadata.type, bytes.length);
    const upload = await this.#request('/v1/media/uploads', { method: 'POST', auth: true, body: {
      conversation_id: conversation, ciphertext_size: bytes.length,
      ciphertext_sha256: createHash('sha256').update(bytes).digest('hex'),
    } });
    const response = await fetch(this.#blobUrl(upload.upload_url, 'upload'), {
      method: 'PUT', body: uploadChunks(bytes, progress), duplex: 'half',
      headers: { ...this.#instanceHeaders(), 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) },
      redirect: 'error', signal: AbortSignal.timeout(120000),
    }).catch(() => { throw new DesktopError('NETWORK_UNAVAILABLE'); });
    const version = response.headers.get('x-amz-version-id');
    if (!response.ok || !version) throw new DesktopError('ATTACHMENT_NOT_READY', response.status);
    progress(bytes.length, 'confirm');
    await this.#request('/v1/media/uploads/' + id(upload.attachment_id) + '/complete', {
      method: 'POST', auth: true, body: { object_version_id: version },
    });
    return { ...metadata, id: upload.attachment_id };
  }

  attachmentName(attachmentId) {
    return this.#attachments.get(id(attachmentId))?.name ?? 'attachment';
  }

  streamableVideo(attachmentId) {
    const entry = this.#attachments.get(id(attachmentId));
    if (!this.#session || entry?.video_chunks !== 1) throw new DesktopError('RESOURCE_NOT_FOUND');
    return { type: entry.type, size: entry.size };
  }

  async #mediaLocation(attachmentId, preview) {
    const path = '/v1/media/attachments/' + id(attachmentId);
    if (preview) {
      try { return await this.#request(path + '/preview', { auth: true }); }
      catch (error) {
        if (!(error.status === 501 && error.code === 'NOT_IMPLEMENTED') && error.code !== 'ROUTE_NOT_FOUND') throw error;
      }
    }
    return this.#request(path + '/download', { auth: true });
  }

  async *videoBytes(attachmentId, start, end, signal) {
    this.streamableVideo(attachmentId);
    const entry = this.#attachments.get(attachmentId);
    const session = this.#sessionGeneration;
    let index = Math.floor(start / videoChunkSize);
    const last = Math.floor(end / videoChunkSize);
    const stride = videoChunkSize + tagSize;
    const location = await this.#mediaLocation(entry.id, true);
    const part = (chunk, index) => chunk.subarray(Math.max(0, start - index * videoChunkSize),
      Math.min(chunk.length, end - index * videoChunkSize + 1));
    for (; index <= last; index++) {
      signal.throwIfAborted();
      if (session !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
      const key = `${entry.id}:${index}`;
      const cached = this.#videoChunks.get(key);
      if (!cached) break;
      this.#videoChunks.delete(key);
      this.#videoChunks.set(key, cached);
      yield part(cached, index);
    }
    if (index > last) return;
    const from = index * stride;
    const to = Math.min(entry.size, (last + 1) * videoChunkSize) + (last + 1) * tagSize - 1;
    const response = await fetch(this.#blobUrl(location.download_url, 'download'), {
      headers: { ...this.#instanceHeaders(), Range: `bytes=${from}-${to}` }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    });
    const total = ciphertextSize(entry);
    const range = response.headers.get('content-range');
    const length = response.headers.get('content-length');
    const full = response.status === 200 && !range && length === String(total);
    if (!full && !(response.status === 206 && range === `bytes ${from}-${to}/${total}` && length === String(to - from + 1))) {
      await response.body?.cancel();
      throw new DesktopError('ATTACHMENT_NOT_READY');
    }
    let skip = full ? from : 0;
    let frame;
    let filled = 0;
    for await (const data of response.body) {
      let offset = Math.min(skip, data.length);
      skip -= offset;
      while (offset < data.length) {
        signal.throwIfAborted();
        if (session !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
        const plainStart = index * videoChunkSize;
        frame ??= Buffer.allocUnsafe(Math.min(videoChunkSize, entry.size - plainStart) + tagSize);
        const count = Math.min(frame.length - filled, data.length - offset);
        frame.set(data.subarray(offset, offset + count), filled);
        filled += count;
        offset += count;
        if (filled !== frame.length) continue;
        const verified = unpackChunk(frame, entry, index);
        this.#videoChunks.set(`${entry.id}:${index}`, verified);
        if (this.#videoChunks.size > 32) this.#videoChunks.delete(this.#videoChunks.keys().next().value);
        yield part(verified, index);
        index++;
        if (index > last) return;
        frame = undefined;
        filled = 0;
      }
    }
    throw new DesktopError('ATTACHMENT_NOT_READY');
  }

  async #attachmentBytes(attachmentId, preview, onProgress, inline = false, signal) {
    signal?.throwIfAborted();
    const entry = this.#attachments.get(id(attachmentId));
    if (!entry || (inline && !entry.albumImage && !canLoadInline(entry.type, entry.size)) ||
        (preview && !canPreview(entry.type, entry.size))) throw new DesktopError('RESOURCE_NOT_FOUND');
    const expected = ciphertextSize(entry);
    const epoch = this.#cacheEpoch;
    const generation = this.#sessionGeneration;
    const progress = transferProgress(onProgress, entry.type, expected);
    progress(0, 'prepare');
    const cached = () => {
      if (!entry.cacheKey || epoch !== this.#cacheEpoch || generation !== this.#sessionGeneration || signal?.aborted) return;
      const bytes = this.#cacheForSession((cache, owner) => cache.media(owner, entry.cacheKey));
      if (bytes) {
        try { return { entry, bytes: unpack(bytes, entry) }; } catch { /* Fetch a fresh copy. */ }
      }
    };
    let location;
    try {
      await this.#deviceEndpoint();
      signal?.throwIfAborted();
      location = await this.#mediaLocation(entry.id, preview);
    } catch (error) {
      if (preview && error.code === 'NETWORK_UNAVAILABLE') {
        const local = cached();
        if (local) return local;
      } else if (entry.cacheKey && generation === this.#sessionGeneration && [403, 404].includes(error.status)) {
        this.#cacheEpoch++;
        this.#cacheForSession((cache, owner) => cache.removeMedia(owner, entry.cacheKey));
      }
      throw error;
    }
    signal?.throwIfAborted();
    const local = cached();
    if (local) return local;
    const timeout = AbortSignal.timeout(120000);
    const response = await fetch(this.#blobUrl(location.download_url, 'download'), {
      headers: this.#instanceHeaders(), redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch(() => { throw new DesktopError('NETWORK_UNAVAILABLE'); });
    if (!response.ok) throw new DesktopError('RESOURCE_NOT_FOUND', response.status);
    try {
      if (response.headers.get('content-length') !== String(expected)) throw new Error('Invalid length');
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.byteLength;
        if (length > expected) throw new Error('Invalid length');
        chunks.push(chunk);
        progress(length);
      }
      progress(length, 'confirm');
      const encrypted = Buffer.concat(chunks, length);
      const bytes = unpack(encrypted, entry);
      if (generation !== this.#sessionGeneration) throw new Error('Session changed');
      if (entry.cacheKey && epoch === this.#cacheEpoch && !entry.video_chunks &&
          /^(audio\/wav|image\/)/.test(entry.type ?? '')) {
        this.#cacheForSession((cache, owner) => cache.saveMedia(owner, entry.cacheKey, encrypted));
      }
      return { entry, bytes };
    } catch {
      throw new DesktopError('ATTACHMENT_NOT_READY');
    }
  }

  async previewAttachment(id, onProgress, inline, signal) {
    const { entry, bytes } = await this.#attachmentBytes(id, true, onProgress, inline, signal);
    const waveform = entry.voice_duration_ms && (entry.voice_waveform ?? voiceWaveform(bytes));
    return { name: entry.name, type: entry.type, bytes, ...(waveform ? { waveform } : {}) };
  }

  async saveAttachment(id, filename, onProgress) {
    const { bytes } = await this.#attachmentBytes(id, false, onProgress);
    await writeFile(filename, bytes);
  }

  async forwardMedia({ messageId, conversationId, encryptionMode, clientId }) {
    const source = id(messageId);
    const destination = id(conversationId);
    if (!uuidPattern.test(clientId)) throw new DesktopError('REQUEST_INVALID');
    if (this.#sending.has(destination)) throw new DesktopError('SEND_IN_PROGRESS');
    this.#sending.add(destination);
    try {
      const pending = this.#pending.get(destination);
      if (pending) {
        if (pending.forwardSource !== source) throw new DesktopError('RETRY_PREVIOUS_MESSAGE');
        return await this.#commitDraft(destination, pending);
      }
      const row = await this.room({ operation: 'message', target: source });
      const items = row.fixture_album ?? (row.fixture_attachment ? [row.fixture_attachment] : []);
      if (!items.length || row.content_state === 'RECALLED') throw new DesktopError('RESOURCE_NOT_FOUND');
      const { attachments } = await this.#request('/v1/messages/' + source + '/forward-media', { method: 'POST', auth: true,
        body: { conversation_id: destination, client_message_id: clientId } });
      const mapping = new Map(attachments.map(item => [item.source_attachment_id, id(item.attachment_id)]));
      const copies = items.map(item => {
        const entry = this.#attachments.get(item.id);
        if (!entry || !mapping.has(item.id)) throw new DesktopError('ATTACHMENT_NOT_READY');
        const { cacheKey, albumImage, ...metadata } = entry;
        return { ...metadata, id: mapping.get(item.id) };
      });
      const message = row.fixture_album ? albumMarker + JSON.stringify({ caption: row.fixture_text, items: copies }) :
        marker + JSON.stringify(copies[0]);
      const draft = await this.#createDraft(destination, message, copies.map(item => item.id), copies[0].type,
        encryptionMode, undefined, undefined, undefined, clientId, source);
      return await this.#commitDraft(destination, draft);
    } finally { this.#sending.delete(destination); }
  }

  async send({ conversationId, message, encryptionMode = 'E2EE', replyTo, topicId, scope }) {
    const conversation = id(conversationId);
    if (this.#sending.has(conversation)) throw new DesktopError('SEND_IN_PROGRESS');
    this.#sending.add(conversation);
    try {
      return await this.#send(conversation, message, encryptionMode, replyTo, topicId, scope);
    } finally {
      this.#sending.delete(conversation);
    }
  }

  async #send(conversation, message, encryptionMode, replyTo, topicId, scope) {
    await this.#deviceEndpoint();
    message = text(message, 1, 4000).trim();
    if (!message) throw new DesktopError('REQUEST_INVALID');
    const draft = this.#pending.get(this.#draftKey(conversation, scope));
    if (draft && draft.text !== message) throw new DesktopError('RETRY_PREVIOUS_MESSAGE');
    return this.#commitDraft(conversation, draft ?? await this.#createDraft(conversation, message, undefined, undefined, encryptionMode, replyTo, topicId, scope));
  }

  #draftKey(conversation, scope) {
    return id(conversation) + (scope ? '|' + id(scope) : '');
  }

  #localStateKey(session) {
    return createHash('sha256').update(this.#storageScope + '|' + id(session.device_id)).digest('hex');
  }

  async #createDraft(conversation, message, attachment, attachmentType, encryptionMode, replyTo, topicId, scope, clientId = randomUUID(), forwardSource) {
    const session = this.#session;
    const generation = this.#sessionGeneration;
    if (!['CLOUD', 'E2EE'].includes(encryptionMode)) throw new DesktopError('REQUEST_INVALID');
    const mls = encryptionMode === 'E2EE' && this.#serverMls;
    if (!this.#fixtures && encryptionMode !== 'CLOUD' && !mls) throw new DesktopError('CRYPTO_NOT_CONFIGURED');
    if (mls && (replyTo || topicId)) throw new DesktopError('REQUEST_INVALID');
    let delivery;
    if (encryptionMode === 'CLOUD') {
      delivery = { cloud_content: message, ...(replyTo && { reply_message_id: id(replyTo) }), ...(topicId && { topic_id: id(topicId) }) };
    } else if (mls) {
      delivery = { crypto_protocol: 'MLS_1' };
    } else {
      const claim = await this.#request('/v1/keys/bundles/claim', { method: 'POST', auth: true, body: {
        conversation_id: conversation, claim_id: randomUUID(),
      } });
      if (!claim.bundles?.length) throw new DesktopError('KEY_PACKAGE_UNAVAILABLE');
      const ciphertext = Buffer.from(message, 'utf8').toString('base64');
      const recipients = new Set([...claim.bundles.map(bundle => bundle.device_id), session.device_id]);
      delivery = {
        device_set_version: claim.device_set_version,
        envelopes: [...recipients].map(recipient_device_id => ({ recipient_device_id, ciphertext })),
      };
    }
    if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
    const draft = { text: message, attachment, attachmentType, scope, forwardSource, body: {
      conversation_id: conversation, client_message_id: clientId,
      encryption_mode: encryptionMode, protocol_version: 1, ...delivery,
      ...(attachment && { attachment_ids: attachment }),
    } };
    try {
      await this.#localState?.save(this.#localStateKey(session), draft);
    } catch {
      throw new DesktopError('LOCAL_OUTBOX_UNAVAILABLE');
    }
    if (generation !== this.#sessionGeneration) throw new DesktopError('AUTH_REQUIRED');
    this.#pending.set(this.#draftKey(conversation, scope), draft);
    return draft;
  }

  async #commitDraft(conversation, draft) {
    const mls = draft.body.crypto_protocol === 'MLS_1' && this.#serverMls;
    if (!this.#fixtures && draft.body.encryption_mode !== 'CLOUD' && !mls) throw new DesktopError('CRYPTO_NOT_CONFIGURED');
    const session = this.#session;
    const generation = this.#sessionGeneration;
    try {
      const ack = mls ? await this.#mlsRun('sendText', { conversationId: conversation, message: draft.text,
        clientId: draft.body.client_message_id, attachmentIds: draft.body.attachment_ids ?? [] }) :
        await this.#request('/v1/messages', { method: 'POST', auth: true, body: draft.body });
      if (generation === this.#sessionGeneration) this.#local.set(ack.message_id, draft.text);
      await this.#forgetDraft(conversation, draft, session);
      return ack;
    } catch (error) {
      if (['FORBIDDEN', 'RESOURCE_NOT_FOUND'].includes(error.code) ||
          error.status >= 400 && error.status < 500 && error.status !== 401 &&
          error.status !== 429 && error.code !== 'DEVICE_REVOKED') {
        await this.#forgetDraft(conversation, draft, session);
      }
      throw error;
    }
  }

  async #forgetDraft(conversation, draft, session) {
    const key = this.#draftKey(conversation, draft.scope);
    if (this.#pending.get(key) !== draft) return;
    try {
      await this.#localState?.remove(this.#localStateKey(session), draft);
    } catch {
      // Preserve the exact request for an idempotent retry if cleanup fails.
      return;
    }
    if (this.#pending.get(key) === draft) this.#pending.delete(key);
  }
}

module.exports = { DesktopApi, DesktopError, endpoint };
