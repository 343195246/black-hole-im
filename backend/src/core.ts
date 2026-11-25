import { Global, Injectable, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg, { type PoolClient, type QueryResultRow } from 'pg';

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

function isLoopbackIp(host: string) {
  const family = isIP(host);
  if (family === 4) return host.startsWith('127.');
  if (family !== 6) return false;
  const address = new URL('http://[' + host + ']').hostname;
  return address === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(address);
}

@Injectable()
export class FixtureConfig {
  readonly app = process.env.IM_APP_ID || 'local';
  readonly database = process.env.IM_DATABASE_URL || '';
  readonly sms = process.env.IM_DEV_SMS_CODE || '012345';
  readonly recoveryMailCode = process.env.IM_DEV_RECOVERY_MAIL_CODE || '';
  readonly host: string;
  readonly port: number;
  readonly profile: 'development' | 'strict';
  readonly signingKey = process.env.IM_SIGNING_KEY || '';
  readonly openapi = process.env.IM_OPENAPI_FILE || contractFile('openapi/v1.json');

  constructor() {
    const mode = process.argv[2];
    if (process.env.NODE_ENV === 'production' || (mode !== '--local-dev' && mode !== '--local-strict')) {
      throw new Error('Production startup is unavailable until real SMS delivery and device proof are implemented. Use the local development launcher for fixtures.');
    }
    if (process.env.IM_DEV_FIXTURES !== '1') {
      throw new Error('This build requires IM_DEV_FIXTURES=1 and is for local fixture testing.');
    }
    if (this.recoveryMailCode && !/^[0-9]{6}$/.test(this.recoveryMailCode)) {
      throw new Error('IM_DEV_RECOVERY_MAIL_CODE must contain six digits.');
    }
    this.profile = mode === '--local-dev' ? 'development' : 'strict';
    const address = process.env.IM_ADDR || '127.0.0.1:8080';
    const match = /^(?:\[([a-f0-9:]+)\]|([0-9.]+)):([0-9]+)$/i.exec(address);
    this.host = match?.[1] || match?.[2] || '';
    this.port = Number(match?.[3]);
    if (!isLoopbackIp(this.host) || !Number.isInteger(this.port) || this.port < 0 || this.port > 65535) {
      throw new Error('IM_ADDR must bind a numeric loopback address and valid port.');
    }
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
    if (databaseHost !== 'localhost' && !isLoopbackIp(databaseHost)) {
      throw new Error('The fixture service requires a loopback PostgreSQL host.');
    }
  }
}

@Injectable()
export class Database implements OnModuleInit, OnApplicationShutdown {
  readonly pool: pg.Pool;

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
    try {
      await this.pool.query('INSERT INTO im.applications(id,name) VALUES($1,$1) ON CONFLICT (id) DO NOTHING', [this.config.app]);
    } catch {
      throw new Error('PostgreSQL schema is unavailable; apply the repository migrations.');
    }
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
