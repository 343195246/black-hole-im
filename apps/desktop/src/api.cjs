const { createHash, randomBytes, randomUUID } = require('node:crypto');

const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ids = /^[A-Za-z0-9_-]{1,128}$/;
const sequence = /^\d{1,19}$/;
const phoneNumber = /^\+[1-9][0-9]{1,14}$/;

function traceRoute(path) {
  return path.split('?', 1)[0].replace(
    /^(\/v1\/(?:devices|conversations|friend-requests)\/)[^/]+/,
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

class DesktopApi {
  #origin;
  #fixtures;
  #deviceStore;
  #trace;
  #loginPhone;
  #session;
  #refreshing;
  #sending = new Set();
  #pending = new Map();
  #local = new Map();

  constructor({ url, fixtures, deviceStore, trace }) {
    this.#origin = endpoint(url, fixtures);
    this.#fixtures = fixtures;
    this.#deviceStore = deviceStore;
    this.#trace = trace;
  }

  async #request(path, { method = 'GET', body, auth = false, retry = true } = {}) {
    const headers = { Accept: 'application/json' };
    const session = this.#session;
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
      outcome = response ? 'INVALID_RESPONSE' : 'NETWORK_UNAVAILABLE';
      throw new DesktopError('NETWORK_UNAVAILABLE');
    } finally {
      if (this.#trace) this.#trace({
        method, route: traceRoute(path), status: response?.status,
        elapsedMs: Math.round(performance.now() - startedAt), outcome,
      });
    }
    if (!response.ok) {
      const code = shape?.error?.code;
      if (auth && retry && this.#fixtures && response.status === 401 && code === 'TOKEN_EXPIRED') {
        if (this.#session === session) await this.#refresh(session);
        if (this.#session?.device_id !== session.device_id) throw new DesktopError('AUTH_REQUIRED', 401);
        return this.#request(path, { method, body, auth, retry: false });
      }
      const header = response.status === 429 ? response.headers.get('Retry-After') : null;
      const retryAfter = header && /^[0-9]+$/.test(header) ? Number(header) : undefined;
      throw new DesktopError(typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : 'REQUEST_FAILED',
        response.status, Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
    }
    return shape.data;
  }

  async #fixtureEndpoint() {
    if (!this.#fixtures) throw new DesktopError('CRYPTO_NOT_CONFIGURED');
    const health = await this.#request('/healthz');
    if (health?.fixture_mode !== true) throw new DesktopError('FIXTURE_SERVER_REQUIRED');
    return health;
  }

  #deviceKey(phone) {
    return createHash('sha256').update(this.#origin + '|' + phone).digest('hex');
  }

  async #proof(purpose, deviceId) {
    const challenge = await this.#request('/v1/auth/device-challenges', {
      method: 'POST', body: { purpose, device_id: deviceId },
    });
    return { challenge_id: challenge.challenge_id, payload: challenge.nonce };
  }

  #sessionView() {
    return this.#session ? { device_id: this.#session.device_id, device_status: this.#session.device_status } : null;
  }

  async #refresh(session) {
    if (!this.#refreshing) {
      this.#refreshing = (async () => {
        const refreshed = await this.#request('/v1/auth/refresh', {
          method: 'POST', body: {
            refresh_token: session.refresh_token,
            device_proof: await this.#proof('REFRESH', session.device_id),
          },
        });
        if (this.#session === session) this.#session = refreshed;
      })().finally(() => { this.#refreshing = undefined; });
    }
    await this.#refreshing;
  }

  async mode() {
    try {
      const health = await this.#request('/healthz');
      return { fixtures: this.#fixtures && health?.fixture_mode === true, connected: true };
    } catch {
      return { fixtures: false, connected: false };
    }
  }

  requestSms(phone) {
    if (typeof phone !== 'string' || !phoneNumber.test(phone)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/auth/sms-verifications', { method: 'POST', body: { phone_number: phone } });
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

  async login({ phone, password }) {
    if (this.#session) throw new DesktopError('SESSION_ALREADY_ACTIVE');
    if (typeof phone !== 'string' || !phoneNumber.test(phone)) throw new DesktopError('REQUEST_INVALID');
    const body = { username_or_phone: phone, password: validPassword(password), device_name: 'Electron Windows' };
    let development = false;
    if (this.#fixtures) {
      development = (await this.#fixtureEndpoint()).fixture_profile === 'development';
      const stored = await this.#deviceStore.get(this.#deviceKey(phone));
      if (stored) {
        body.device_id = id(stored);
        body.device_proof = await this.#proof('LOGIN', body.device_id);
      }
    }
    this.#session = await this.#request('/v1/auth/login', { method: 'POST', body });
    this.#loginPhone = phone;
    if (development) return { ...this.#sessionView(), fixture_profile: 'development' };
    return this.#sessionView();
  }

  async activate() {
    if (!this.#session) throw new DesktopError('AUTH_REQUIRED', 401);
    if (this.#session.device_status === 'ACTIVE') return this.#sessionView();
    await this.#fixtureEndpoint();
    const deviceId = id(this.#session.device_id);
    const verification = await this.#request('/v1/devices/' + deviceId + '/verification', { method: 'PUT', auth: true, body: {
      public_identity: randomBytes(32).toString('base64'),
      device_proof: await this.#proof('REGISTER_DEVICE', deviceId),
    } });
    this.#session.device_status = verification.status;
    await this.#deviceStore.set(this.#deviceKey(this.#loginPhone), deviceId);
    return { ...this.#sessionView(), verification_id: verification.verification_id };
  }

  async verification() {
    const deviceId = id(this.#session?.device_id);
    const verification = await this.#request('/v1/devices/' + deviceId + '/verification', { auth: true });
    this.#session.device_status = verification.status;
    return { ...this.#sessionView(), verification_id: verification.verification_id };
  }

  async approve(deviceId) {
    await this.#fixtureEndpoint();
    const path = '/v1/devices/' + id(deviceId);
    const request = await this.#request(path + '/verification', { auth: true });
    return this.#request(path + '/verify', { method: 'POST', auth: true, body: {
      verification_id: id(request.verification_id),
      approval_proof: await this.#proof('APPROVE_DEVICE', deviceId),
    } });
  }

  async logout() {
    try {
      if (this.#session) await this.#request('/v1/auth/logout', { method: 'POST', auth: true });
    } finally {
      this.#session = this.#loginPhone = undefined;
      this.#pending.clear();
      this.#local.clear();
    }
  }

  list(section) {
    const paths = {
      conversations: '/v1/conversations', contacts: '/v1/contacts',
      inbox: '/v1/friend-requests?direction=INBOUND', devices: '/v1/devices',
    };
    if (!Object.hasOwn(paths, section)) throw new DesktopError('REQUEST_INVALID');
    return this.#request(paths[section], { auth: true });
  }

  search(query) {
    return this.#request('/v1/users/search?q=' + encodeURIComponent(text(query, 1, 128)), { auth: true });
  }

  requestFriend(userId) {
    return this.#request('/v1/friend-requests', { method: 'POST', auth: true, body: { target_user_id: id(userId) } });
  }

  decide({ requestId, decision }) {
    if (!['ACCEPT', 'REJECT'].includes(decision)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/friend-requests/' + id(requestId) + '/decision', {
      method: 'POST', auth: true, body: { decision },
    });
  }

  open(userId) {
    return this.#request('/v1/conversations', { method: 'POST', auth: true, body: { type: 'DIRECT', peer_user_id: id(userId) } });
  }

  revoke(deviceId) {
    if (deviceId === this.#session?.device_id) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/devices/' + id(deviceId), { method: 'DELETE', auth: true });
  }

  async history({ conversationId, before }) {
    const conversation = id(conversationId);
    if (before != null && (typeof before !== 'string' || !sequence.test(before))) throw new DesktopError('REQUEST_INVALID');
    const path = '/v1/conversations/' + conversation + '/messages?limit=50' + (before ? '&before_seq=' + before : '');
    const page = await this.#request(path, { auth: true });
    return {
      ...page,
      items: page.items.map(({ envelope, ...row }) => {
        let fixture_text;
        if (this.#fixtures && this.#loginPhone !== undefined && row.protocol_version === 1) {
          fixture_text = envelope?.ciphertext ? Buffer.from(envelope.ciphertext, 'base64').toString('utf8') :
            this.#local.get(row.message_id);
          const draft = this.#pending.get(conversation);
          if (draft && row.sender_device_id === this.#session?.device_id &&
              row.client_message_id === draft.body.client_message_id) {
            fixture_text = draft.text;
            this.#local.set(row.message_id, draft.text);
            this.#pending.delete(conversation);
          }
        }
        return { ...row, fixture_text };
      }),
    };
  }

  markRead({ conversationId, seq }) {
    if (typeof seq !== 'string' || !sequence.test(seq)) throw new DesktopError('REQUEST_INVALID');
    return this.#request('/v1/conversations/' + id(conversationId) + '/read-cursor', {
      method: 'PUT', auth: true, body: { read_through_seq: seq },
    });
  }

  pending(conversationId) {
    return this.#pending.get(id(conversationId))?.text ?? null;
  }

  async send({ conversationId, message }) {
    const conversation = id(conversationId);
    if (this.#sending.has(conversation)) throw new DesktopError('SEND_IN_PROGRESS');
    this.#sending.add(conversation);
    try {
      return await this.#send(conversation, message);
    } finally {
      this.#sending.delete(conversation);
    }
  }

  async #send(conversation, message) {
    await this.#fixtureEndpoint();
    message = text(message, 1, 4000).trim();
    if (!message) throw new DesktopError('REQUEST_INVALID');
    let draft = this.#pending.get(conversation);
    if (draft && draft.text !== message) throw new DesktopError('RETRY_PREVIOUS_MESSAGE');
    if (!draft) {
      const claim = await this.#request('/v1/keys/bundles/claim', { method: 'POST', auth: true, body: {
        conversation_id: conversation, claim_id: randomUUID(),
      } });
      if (!claim.bundles?.length) throw new DesktopError('KEY_PACKAGE_UNAVAILABLE');
      const ciphertext = Buffer.from(message, 'utf8').toString('base64');
      draft = { text: message, body: {
        conversation_id: conversation, client_message_id: randomUUID(),
        encryption_mode: 'E2EE', protocol_version: 1, device_set_version: claim.device_set_version,
        envelopes: claim.bundles.map(bundle => ({ recipient_device_id: bundle.device_id, ciphertext })),
      } };
      this.#pending.set(conversation, draft);
    }
    try {
      const ack = await this.#request('/v1/messages', { method: 'POST', auth: true, body: draft.body });
      this.#pending.delete(conversation);
      this.#local.set(ack.message_id, message);
      return ack;
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && error.status !== 429) this.#pending.delete(conversation);
      throw error;
    }
  }
}

module.exports = { DesktopApi, DesktopError, endpoint };
