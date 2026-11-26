import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as oidc from 'openid-client';
import { Admin } from '../dist/admin.js';
import { Tokens } from '../dist/core.js';

test('review login binds the authorization code to one browser flow and verifies the signed ID token', async t => {
  const issuer = 'https://id.example.test';
  const origin = 'https://admin.example.test';
  const clientId = 'review-console';
  const previous = process.env.IM_ADMIN_ORIGIN;
  process.env.IM_ADMIN_ORIGIN = origin;
  t.after(() => {
    if (previous === undefined) delete process.env.IM_ADMIN_ORIGIN;
    else process.env.IM_ADMIN_ORIGIN = previous;
  });
  const config = { app: 'local', signingKey: 'synthetic test signing key' };
  let flow;
  let session;
  const db = {
    pool: { query: async (sql, args) => {
      if (sql.includes('DELETE FROM im.admin_login_flows') && sql.includes('RETURNING')) {
        if (!flow || !flow.digest.equals(args[0]) || flow.state !== args[1]) return { rows: [] };
        const value = flow;
        flow = undefined;
        return { rows: [value] };
      }
      if (sql.includes('INSERT INTO im.admin_login_flows')) {
        const [digest, state, nonce, verifier] = args;
        flow = { digest, state, nonce, verifier };
      }
      if (sql.includes('FROM im.admin_subjects')) {
        assert.deepEqual(args, [issuer, 'reviewer']);
        return { rows: [{ id: 'operator' }] };
      }
      if (sql.includes('INSERT INTO im.admin_sessions')) session = args;
      return { rows: [] };
    } },
    mutate(work) { return work(this.pool); },
  };
  const provider = new oidc.Configuration({
    issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks',
  }, clientId, 'synthetic-secret');
  oidc.enableNonRepudiationChecks(provider);
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let auth;
  let tampered = true;
  provider[oidc.customFetch] = async (url, options) => {
    if (String(url) === issuer + '/jwks') {
      return Response.json({ keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' }] });
    }
    assert.equal(String(url), issuer + '/token');
    const body = new URLSearchParams(options.body);
    assert.equal(body.get('redirect_uri'), origin + '/admin/auth/callback');
    assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), auth.searchParams.get('code_challenge'));
    const now = Math.floor(Date.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode({
      iss: issuer, sub: 'reviewer', aud: clientId, iat: now, exp: now + 120, nonce: auth.searchParams.get('nonce'),
    });
    const signature = sign('sha256', Buffer.from(input), key.privateKey);
    if (tampered) signature[0] ^= 1;
    return Response.json({ access_token: 'test-token', token_type: 'Bearer', id_token: input + '.' + signature.toString('base64url') });
  };
  const admin = new Admin(db, config, new Tokens(config));
  admin.provider = () => provider;
  const cookies = new Map();
  const res = {
    cookie(name, value, options) { cookies.set(name, value); assert.equal(options.secure, true); },
    clearCookie(name) { cookies.delete(name); },
    redirect(_status, url) { this.location = url; },
  };
  async function login() {
    await admin.login(res);
    auth = new URL(res.location);
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    return {
      req: { headers: { cookie: '__Host-im_admin_flow=' + cookies.get('__Host-im_admin_flow') } },
      query: new URLSearchParams({ state: auth.searchParams.get('state'), code: 'test-code' }),
    };
  }
  let attempt = await login();
  await assert.rejects(admin.callback(attempt.req, res, attempt.query), { status: 401 });
  assert.equal(session, undefined);
  tampered = false;
  await assert.rejects(admin.callback(attempt.req, res, attempt.query), { status: 401 });
  attempt = await login();
  await admin.callback(attempt.req, res, attempt.query);
  assert.equal(session[1], 'operator');
  assert.ok(cookies.has('__Host-im_admin'));
  assert.equal(res.location, '/?mode=live');
});
