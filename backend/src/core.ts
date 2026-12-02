import { Global, Injectable, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg, { type PoolClient, type QueryResultRow } from 'pg';
import { developmentOptions, isDevelopmentCommand, isLoopbackIp, parseFixtureAddress } from './local-config.js';

export const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
export const payloadLimit = 256 * 1024;
export const contractFile = (name: string) => fileURLToPath(new URL('../../contracts/' + name, import.meta.url));

export type Principal = { user_id: string; device_id: string; status: string; session_id: string };
export type Queryable = Pick<PoolClient, 'query'>;

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) {
    super(message);
  }
}
export const fail = (status: number, code: string, message: string) => new ApiError(status, code, message);
export const invalid = () => fail(400, 'REQUEST_INVALID', 'The request is invalid.');
export const unauthorized = () => fail(401, 'AUTH_REQUIRED', 'Sign in to continue.');
export const missing = () => fail(404, 'RESOURCE_NOT_FOUND', 'The resource is unavailable.');
export const unavailable = () => fail(503, 'TEMPORARILY_UNAVAILABLE', 'Service temporarily unavailable.');
export const notImplemented = () => fail(501, 'NOT_IMPLEMENTED', 'The operation is not implemented in this fixture build.');

export function sqlState(error: unknown) {
  if (error && typeof error === 'object' && 'code' in error) return error.code;
}

export const newId = (prefix: string) => prefix + '_' + randomBytes(16).toString('hex');
export const nowSeconds = () => Math.floor(Date.now() / 1000);
export const sortedPair = (a: string, b: string) => a < b ? [a, b] : [b, a];

export function counter(value: string) {
  if (!/^(0|[1-9][0-9]{0,18})$/.test(value) || BigInt(value) > 9223372036854775807n) throw invalid();
  return BigInt(value);
}

export function uuid(value: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) throw invalid();
  return value.toLowerCase();
}

export function pageLimit(query: URLSearchParams) {
  const raw = query.get('limit');
  if (!raw) return 50;
  const limit = Number(raw);
  if (!/^[+-]?[0-9]+$/.test(raw) || limit < 1 || limit > 200) throw invalid();
  return limit;
}

// PostgreSQL stores microseconds. Retain them when projecting old messages
// through REST and stamped Protobuf events.
class DatabaseTime extends Date {
  constructor(input: string, private readonly fraction: string) {
    super(input);
  }

  override toJSON() {
    const fraction = this.fraction.replace(/0+$/, '');
    const offset = -this.getTimezoneOffset();
    const absolute = Math.abs(offset);
    const hours = String(Math.floor(absolute / 60)).padStart(2, '0');
    const minutes = String(absolute % 60).padStart(2, '0');
    const zone = offset === 0 ? 'Z' : (offset > 0 ? '+' : '-') + hours + ':' + minutes;
    const local = new Date(this.getTime() + offset * 60000).toISOString();
    return local.replace(/\.\d{3}Z$/, (fraction ? '.' + fraction : '') + zone);
  }
}

const databaseTypes: NonNullable<pg.PoolConfig['types']> = {
  getTypeParser(oid, format = 'text') {
    const fallback = pg.types.getTypeParser(oid, format);
    if (oid !== pg.types.builtins.TIMESTAMPTZ || format !== 'text') return fallback;
    return (input: string) => {
      const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2})(?::(\d{2}))?$/.exec(input);
      if (!match) return fallback(input);
      const [, date, time, fraction = '', hour, minute = '00'] = match;
      return new DatabaseTime(date + 'T' + time + '.' + (fraction + '000').slice(0, 3) + hour + ':' + minute, fraction);
    };
  },
};

@Injectable()
export class FixtureConfig {
  readonly production = process.argv[2] === '--production';
  readonly pushEnvironment = process.env.IM_PUSH_ENVIRONMENT || (this.production ? 'production' : 'fixture');
  readonly smsHourlyLimit = Number(process.env.IM_SMS_HOURLY_LIMIT || 60);
  readonly initialAccessMode = process.env.IM_INITIAL_ACCESS_MODE || 'PUBLIC';
  private readonly accessKeyHash = process.env.IM_INSTANCE_ACCESS_KEY_SHA256 || '';
  readonly connectionMode = this.accessKeyHash ? 'KEY' : 'PUBLIC';

  acceptsAccessKey(value: string | string[] | undefined): boolean {
    if (!this.accessKeyHash) return true;
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
    const digest = createHash('sha256').update(value, 'ascii').digest();
    return timingSafeEqual(digest, Buffer.from(this.accessKeyHash, 'hex'));
  }
  readonly app = process.env.IM_APP_ID || 'local';
  readonly database = process.env.IM_DATABASE_URL || '';
  readonly sms = process.env.IM_DEV_SMS_CODE || '012345';
  readonly recoveryMailCode = process.env.IM_DEV_RECOVERY_MAIL_CODE || '';
  readonly host: string;
  readonly port: number;
  readonly profile: 'development' | 'strict';
  readonly signingKey = process.env.IM_SIGNING_KEY || '';
  readonly cloudContentKey = process.env.IM_CLOUD_CONTENT_KEY || '';
  readonly openapi = process.env.IM_OPENAPI_FILE || contractFile('openapi/v1.json');

  constructor() {
    const mode = process.argv[2];
    const development = isDevelopmentCommand(mode);
    if (this.accessKeyHash && (!this.production || !/^[0-9a-f]{64}$/i.test(this.accessKeyHash))) {
      throw new Error('IM_INSTANCE_ACCESS_KEY_SHA256 requires a self-hosted instance and a 64-character hexadecimal digest.');
    }
    if (!['INVITE', 'PUBLIC'].includes(this.initialAccessMode)) throw new Error('Invalid IM_INITIAL_ACCESS_MODE.');
    if (this.production) {
      if (!Number.isSafeInteger(this.smsHourlyLimit) || this.smsHourlyLimit < 1 || this.smsHourlyLimit > 10000) {
        throw new Error('IM_SMS_HOURLY_LIMIT must be between 1 and 10000.');
      }
      const origin = URL.parse(process.env.IM_MEDIA_ORIGIN || '');
      if (process.env.IM_DEV_FIXTURES === '1' || process.env.IM_DEV_SMS_CODE || this.recoveryMailCode) {
        throw new Error('Remove development fixtures and fixed verification codes from the production environment.');
      }
      if (!this.cloudContentKey || origin?.protocol !== 'https:' || origin.origin !== process.env.IM_MEDIA_ORIGIN) {
        throw new Error('Configure a stable IM_CLOUD_CONTENT_KEY and the public HTTPS IM_MEDIA_ORIGIN.');
      }
    } else if (process.env.NODE_ENV === 'production' || (!development && mode !== '--local-dev' && mode !== '--local-strict') || process.env.IM_DEV_FIXTURES !== '1') {
      throw new Error('This build requires IM_DEV_FIXTURES=1 and is for local fixture testing.');
    }
    if (this.recoveryMailCode && !/^[0-9]{6}$/.test(this.recoveryMailCode)) {
      throw new Error('IM_DEV_RECOVERY_MAIL_CODE must contain six digits.');
    }
    if (this.cloudContentKey && !/^[a-f0-9]{64}$/i.test(this.cloudContentKey)) {
      throw new Error('IM_CLOUD_CONTENT_KEY must contain a stable 32-byte key encoded as hexadecimal.');
    }
    const options = development ? developmentOptions(mode) : undefined;
    this.profile = options?.profile ?? (mode === '--local-dev' ? 'development' : 'strict');
    const { host, port } = parseFixtureAddress(process.env.IM_ADDR || '127.0.0.1:8080', 0, this.production || options?.listenOnAllInterfaces);
    this.host = host;
    this.port = port;
    if (!/^postgres(?:ql)?:\/\//.test(this.database) || !identifier.test(this.app)
      || Buffer.byteLength(this.signingKey) < 32 || !/^[0-9]{6}$/.test(this.sms)) {
      throw new Error('Set IM_DATABASE_URL, a valid IM_APP_ID and IM_SIGNING_KEY of at least 32 bytes.');
    }
    let databaseHost: string;
    try {
      databaseHost = new pg.Client({ connectionString: this.database }).host;
    } catch {
      throw new Error('Invalid PostgreSQL connection configuration.');
    }
    if (!this.production && databaseHost !== 'localhost' && !isLoopbackIp(databaseHost)) {
      throw new Error('The fixture service requires a loopback PostgreSQL host.');
    }
  }
}

@Injectable()
export class Database implements OnModuleInit, OnApplicationShutdown {
  readonly pool: pg.Pool;
  instanceId?: string;

  constructor(private readonly config: FixtureConfig) {
    try {
      this.pool = new pg.Pool({
        connectionString: config.database, connectionTimeoutMillis: 5000, statement_timeout: 10000, types: databaseTypes,
      });
    } catch {
      throw new Error('Invalid PostgreSQL connection configuration.');
    }
    this.pool.on('error', () => console.error('An idle PostgreSQL connection failed.'));
  }

  async onModuleInit() {
    try {
      await this.pool.query('SELECT 1');
    } catch (error) {
      const code = sqlState(error);
      if (code === '28P01' || code === '28000') {
        throw new Error('PostgreSQL rejected authentication; check the username and password in IM_DATABASE_URL.');
      }
      if (code === '3D000') throw new Error('PostgreSQL database does not exist; check IM_DATABASE_URL.');
      throw new Error('PostgreSQL connection failed; check IM_DATABASE_URL and the PostgreSQL server log.');
    }
    const runtime = this.config.production ? 'SELF_HOSTED' : 'FIXTURE';
    try {
      const bound = await this.pool.query<{ instance_id: string }>(`INSERT INTO im.applications(id,name,runtime_kind,access_mode) VALUES($1,$1,$2,$3)
        ON CONFLICT (id) DO UPDATE SET runtime_kind=excluded.runtime_kind
        WHERE im.applications.runtime_kind IS NULL OR im.applications.runtime_kind=excluded.runtime_kind RETURNING instance_id`,
      [this.config.app, runtime, this.config.initialAccessMode]);
      this.instanceId = bound.rows[0]?.instance_id;
    } catch {
      throw new Error('PostgreSQL schema is unavailable; apply the repository migrations.');
    }
    if (!this.instanceId) throw new Error('This instance belongs to another runtime. Use a separate IM_APP_ID or database for self-hosted deployments.');
  }

  async onApplicationShutdown() {
    await this.pool.end();
  }

  async mutate<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await tx.query('BEGIN');
      // Serialize fixture mutations for each application across API processes.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [this.config.app]);
      const result = await work(tx);
      await tx.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await tx.query('ROLLBACK');
      } catch {
        releaseError = new Error('PostgreSQL rollback failed.');
      }
      throw error;
    } finally {
      tx.release(releaseError);
    }
  }
}

export async function first<T extends QueryResultRow>(q: Queryable, sql: string, params: unknown[]) {
  return (await q.query<T>(sql, params)).rows[0];
}

export async function required<T extends QueryResultRow>(q: Queryable, sql: string, params: unknown[]) {
  const row = await first<T>(q, sql, params);
  if (!row) throw missing();
  return row;
}

type PageClaim = { App: string; Device: string; Path: string; Filters: string; After: string; Expiry: number };
const losslessJson = JSON as JSON & { rawJSON(text: string): object };

@Injectable()
export class Tokens {
  constructor(private readonly config: FixtureConfig) {}

  digest(label: string, value: string | Buffer) {
    return createHmac('sha256', this.config.signingKey).update(label).update('\0').update(value).digest();
  }

  seal(label: string, value: object) {
    // Keep the original numeric token representation without rounding int64 positions.
    const json = JSON.stringify(value, (_key, field: unknown) =>
      typeof field === 'bigint' ? losslessJson.rawJSON(field.toString()) : field);
    const text = Buffer.from(json).toString('base64url');
    return text + '.' + this.digest(label, text).toString('base64url');
  }

  unseal<T>(label: string, value: string): T | undefined {
    const [text, signature, ...extra] = value.split('.');
    if (!text || text.length > 4096 || !signature || extra.length || !/^[a-z0-9_-]+$/i.test(signature)) return;
    const actual = Buffer.from(signature, 'base64url');
    const expected = this.digest(label, text);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return;
    try {
      return JSON.parse(Buffer.from(text, 'base64url').toString('utf8'), (key, field, context?: { source?: string }) =>
        (key === 'Position' || key === 'After') && typeof field === 'number' ? BigInt(context!.source!) : field) as T;
    } catch {
      return undefined;
    }
  }

  page(query: URLSearchParams, path: string, principal: Principal) {
    const limit = pageLimit(query);
    const token = query.get('page_token');
    if (!token) return { limit, after: '' };
    const pass = this.unseal<PageClaim>('page', token);
    if (!pass || pass.App !== this.config.app || pass.Device !== principal.device_id || pass.Path !== path
      || pass.Filters !== this.filters(query) || pass.Expiry < nowSeconds()) throw invalid();
    return { limit, after: pass.After };
  }

  list<T extends Record<string, unknown>>(
    query: URLSearchParams, path: string, principal: Principal, items: T[], limit: number, key: keyof T,
  ) {
    const next_page_token = items.length > limit ? this.seal('page', {
      App: this.config.app, Device: principal.device_id, Path: path, Filters: this.filters(query),
      After: items[limit - 1][key], Expiry: nowSeconds() + 900,
    }) : null;
    return { items: items.slice(0, limit), next_page_token };
  }

  private filters(query: URLSearchParams) {
    const filters = new URLSearchParams(query);
    filters.delete('page_token');
    filters.sort();
    return filters.toString().replaceAll('*', '%2A').replaceAll('%7E', '~');
  }
}

@Global()
@Module({ providers: [FixtureConfig, Database, Tokens], exports: [FixtureConfig, Database, Tokens] })
export class CoreModule {}
