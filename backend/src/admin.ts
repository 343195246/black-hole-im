import { Injectable, Module } from '@nestjs/common';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import * as oidc from 'openid-client';
import {
  Database, FixtureConfig, Tokens, fail, first, identifier, invalid, missing,
  newId, nowSeconds, pageLimit, required, unavailable, unauthorized, type Queryable,
} from './core.js';
import { openText, sealedTextKey } from './sealed-text.js';

const sessionCookie = '__Host-im_admin';
const flowCookie = '__Host-im_admin_flow';
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' } as const;
const states = ['PENDING', 'IN_REVIEW', 'RESOLVED', 'REJECTED'];
const reportColumns = `r.id AS report_id,r.status,r.updated_at,r.reporter_id,r.target_type,r.target_id,
  r.reason,r.resolution_note,exists(SELECT 1 FROM im.report_evidence e WHERE e.app_id=r.app_id AND e.report_id=r.id) AS has_evidence`;
type Session = { id: string; subject_id: string; expires_at: Date };
type Flow = { state: string; nonce: string; verifier: string };
type ReportPage = { subject: string; app: string; status: string | null; id: string; expiry: number };
type Review = { status: string; resolution_note: string };
const forbidden = () => fail(403, 'FORBIDDEN', 'The operation is not permitted.');

function cookie(req: Request, name: string) {
  const pairs = req.headers.cookie?.split(';').map(pair => pair.trim()).filter(pair => pair.startsWith(name + '='));
  const value = pairs?.length === 1 ? pairs[0].slice(name.length + 1) : '';
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : '';
}

@Injectable()
export class Admin {
  private readonly origin = process.env.IM_ADMIN_ORIGIN || '';
  private readonly issuer = process.env.IM_ADMIN_OIDC_ISSUER || '';
  private readonly clientId = process.env.IM_ADMIN_OIDC_CLIENT_ID || '';
  private readonly secret = process.env.IM_ADMIN_OIDC_CLIENT_SECRET || '';
  private configuration?: Promise<oidc.Configuration>;

  constructor(private readonly db: Database, private readonly config: FixtureConfig, private readonly tokens: Tokens) {}

  private provider() {
    const origin = URL.parse(this.origin);
    const issuer = URL.parse(this.issuer);
    if (origin?.protocol !== 'https:' || origin.origin !== this.origin || issuer?.protocol !== 'https:' ||
        issuer.username || issuer.password || issuer.search || issuer.hash || !this.clientId || !this.secret) throw unavailable();
    this.configuration ??= oidc.discovery(issuer, this.clientId, this.secret, undefined, {
      execute: [oidc.enableNonRepudiationChecks],
    }).catch(() => {
      this.configuration = undefined;
      throw unavailable();
    });
    return this.configuration;
  }

  async login(res: Response) {
    const provider = await this.provider();
    const id = randomBytes(32).toString('base64url');
    const flow = { state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier() };
    const url = oidc.buildAuthorizationUrl(provider, {
      redirect_uri: this.origin + '/admin/auth/callback', scope: 'openid', state: flow.state, nonce: flow.nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier), code_challenge_method: 'S256',
    });
    await this.db.mutate(async tx => {
      await tx.query('DELETE FROM im.admin_login_flows WHERE expires_at<=now()');
      await tx.query(`INSERT INTO im.admin_login_flows(digest,state,nonce,verifier,expires_at)
        VALUES($1,$2,$3,$4,now()+interval '5 minutes')`,
      [this.tokens.digest('admin-flow', id), flow.state, flow.nonce, flow.verifier]);
    });
    res.cookie(flowCookie, id, { ...cookieOptions, maxAge: 300_000 });
    res.redirect(302, url.href);
  }

  async callback(req: Request, res: Response, query: URLSearchParams) {
    const id = cookie(req, flowCookie);
    res.clearCookie(flowCookie, cookieOptions);
    if (!id) throw unauthorized();
    const provider = await this.provider();
    if (query.getAll('state').length !== 1 || query.getAll('code').length !== 1) throw unauthorized();
    const flow = await first<Flow>(this.db.pool, `DELETE FROM im.admin_login_flows
      WHERE digest=$1 AND state=$2 AND expires_at>now() RETURNING state,nonce,verifier`,
    [this.tokens.digest('admin-flow', id), query.get('state')]);
    if (!flow) throw unauthorized();
    const url = new URL('/admin/auth/callback', this.origin);
    url.search = query.toString();
    const result = await oidc.authorizationCodeGrant(provider, url, {
      expectedState: flow.state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier,
    }).catch(() => { throw unauthorized(); });
    const claims = result.claims();
    if (!claims) throw unauthorized();
    const session = randomBytes(32).toString('base64url');
    const previous = cookie(req, sessionCookie);
    await this.db.mutate(async tx => {
      const subject = await first<{ id: string }>(tx, `SELECT id FROM im.admin_subjects
        WHERE issuer=$1 AND subject=$2 AND disabled_at IS NULL FOR SHARE`, [claims.iss, claims.sub]);
      if (!subject) throw unauthorized();
      if (previous) await tx.query('UPDATE im.admin_sessions SET revoked_at=now() WHERE session_digest=$1 AND revoked_at IS NULL',
        [this.tokens.digest('admin-session', previous)]);
      await tx.query(`INSERT INTO im.admin_sessions(id,subject_id,session_digest,expires_at)
        VALUES($1,$2,$3,now()+interval '8 hours')`, [newId('admin'), subject.id, this.tokens.digest('admin-session', session)]);
    });
    res.cookie(sessionCookie, session, { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 });
    res.redirect(303, '/?mode=live');
  }

  private validCsrf(req: Request, csrf: string) {
    const received = req.get('x-csrf-token') || '';
    return !!this.origin && req.get('origin') === this.origin && Buffer.byteLength(received) === csrf.length &&
      timingSafeEqual(Buffer.from(received), Buffer.from(csrf));
  }

  private async session(tx: Queryable, req: Request) {
    const token = cookie(req, sessionCookie);
    if (!token) throw unauthorized();
    const csrf = this.tokens.digest('admin-csrf', token).toString('base64url');
    const row = await first<Session>(tx, `UPDATE im.admin_sessions s SET last_activity_at=greatest(s.last_activity_at,now())
      FROM im.admin_subjects a WHERE a.id=s.subject_id AND a.disabled_at IS NULL AND s.session_digest=$1
        AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_activity_at>now()-interval '30 minutes'
      RETURNING s.id,s.subject_id,least(s.expires_at,s.last_activity_at+interval '30 minutes') AS expires_at`,
    [this.tokens.digest('admin-session', token)]);
    if (!row) throw unauthorized();
    return { ...row, csrf_token: csrf };
  }

  async current(req: Request) {
    const { subject_id, expires_at, csrf_token } = await this.session(this.db.pool, req);
    const { rows: grants } = await this.db.pool.query(`SELECT app_id,array_agg(permission ORDER BY permission) AS permissions
      FROM im.admin_grants WHERE subject_id=$1 AND revoked_at IS NULL GROUP BY app_id ORDER BY app_id`, [subject_id]);
    return { subject_id, expires_at, csrf_token, grants };
  }

  async logout(req: Request, res: Response) {
    await this.db.mutate(async tx => {
      const session = await this.session(tx, req);
      if (!this.validCsrf(req, session.csrf_token)) throw forbidden();
      await tx.query('UPDATE im.admin_sessions SET revoked_at=now() WHERE id=$1', [session.id]);
    });
    res.clearCookie(sessionCookie, cookieOptions);
  }

  private async audit(tx: Queryable, app: string, subject: string, action: string, target: string, result: string) {
    await tx.query(`INSERT INTO im.audit_logs(app_id,actor_subject,action,target_id,result)
      VALUES(coalesce((SELECT id FROM im.applications WHERE id=$1),$6),$2,$3,$4,$5)`,
    [app, subject, action, target, result, this.config.app]);
  }

  private async scoped<T>(
    req: Request, app: string, action: string, target: string, extra: string | null,
    work: (tx: Queryable, subject: string) => Promise<T>,
  ) {
    if (!identifier.test(app) || !identifier.test(target)) throw invalid();
    const outcome = await this.db.mutate(async tx => {
      const { subject_id, csrf_token } = await this.session(tx, req);
      if (action === 'REPORT_RESOLVE' && !this.validCsrf(req, csrf_token)) {
        await this.audit(tx, app, subject_id, action, target, 'DENIED');
        return { allowed: false } as const;
      }
      const { rows } = await tx.query<{ permission: string }>(`SELECT permission FROM im.admin_grants
        WHERE app_id=$1 AND subject_id=$2 AND revoked_at IS NULL FOR SHARE`, [app, subject_id]);
      const permissions = new Set(rows.map(row => row.permission));
      if (!permissions.has('REPORT_READ') || (extra && !permissions.has(extra))) {
        await this.audit(tx, app, subject_id, action, target, 'DENIED');
        return { allowed: false } as const;
      }
      return { allowed: true, value: await work(tx, subject_id) } as const;
    });
    if (!outcome.allowed) throw forbidden();
    return outcome.value;
  }

  list(req: Request, query: URLSearchParams) {
    const app = query.get('app_id') || '';
    const status = query.get('status');
    const token = query.get('page_token');
    const limit = pageLimit(query);
    if (status !== null && !states.includes(status)) throw invalid();
    return this.scoped(req, app, 'REPORT_READ', app, null, async (tx, subject) => {
      const page = token ? this.tokens.unseal<ReportPage>('admin-report-page', token) : undefined;
      if (token && (!page || page.subject !== subject || page.app !== app || page.status !== status || page.expiry <= nowSeconds())) throw invalid();
      const { rows } = await tx.query<{ report_id: string }>(`SELECT ${reportColumns} FROM im.reports r
        WHERE r.app_id=$1 AND ($2::text IS NULL OR r.status=$2) AND r.id>$3 ORDER BY r.id LIMIT $4`,
      [app, status, page?.id ?? '', limit + 1]);
      const next_page_token = rows.length > limit ? this.tokens.seal('admin-report-page', {
        subject, app, status, id: rows[limit - 1].report_id, expiry: nowSeconds() + 900,
      }) : null;
      return { items: rows.slice(0, limit), next_page_token };
    });
  }

  detail(req: Request, app: string, id: string) {
    return this.scoped(req, app, 'REPORT_READ', id, null, tx =>
      required(tx, `SELECT ${reportColumns} FROM im.reports r WHERE r.app_id=$1 AND r.id=$2`, [app, id]));
  }

  evidence(req: Request, app: string, id: string) {
    return this.scoped(req, app, 'REPORT_EVIDENCE_READ', id, 'REPORT_EVIDENCE_READ', async (tx, subject) => {
      const evidence = await first<{ evidence_ciphertext: Buffer }>(tx, `SELECT evidence_ciphertext FROM im.report_evidence
        WHERE app_id=$1 AND report_id=$2`, [app, id]);
      if (!evidence) throw missing();
      const evidence_text = openText(sealedTextKey(this.config.signingKey, app, 'report-evidence'), evidence.evidence_ciphertext, id);
      await this.audit(tx, app, subject, 'REPORT_EVIDENCE_READ', id, 'SUCCESS');
      return { report_id: id, evidence_text };
    });
  }

  review(req: Request, app: string, id: string, { status, resolution_note }: Review) {
    if (!states.slice(1).includes(status) || !resolution_note.trim() || [...resolution_note].length > 1000 ||
        resolution_note.includes('\0')) throw invalid();
    return this.scoped(req, app, 'REPORT_RESOLVE', id, 'REPORT_RESOLVE', async (tx, subject) => {
      const report = await required(tx, `UPDATE im.reports r SET status=$3,resolution_note=$4,updated_at=now()
        WHERE r.app_id=$1 AND r.id=$2 RETURNING ${reportColumns}`, [app, id, status, resolution_note]);
      await this.audit(tx, app, subject, 'REPORT_RESOLVE', id, 'SUCCESS');
      return report;
    });
  }
}

@Module({ providers: [Admin], exports: [Admin] })
export class AdminModule {}
