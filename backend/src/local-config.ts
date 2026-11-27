import { randomBytes } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createConnection, isIP } from 'node:net';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

type DevelopmentCommand = '--dev' | '--dev-strict';

const optionAliases = new Map([
  ['-databaseurl', '--database-url'],
  ['-envfile', '--env-file'],
  ['-port', '--port'],
  ['-strict', '--strict'],
]);

const environmentFileOption = { type: 'string' } as const;

function commandArguments() {
  return process.argv.slice(3).map(arg => optionAliases.get(arg.toLowerCase()) ?? arg);
}

export function isDevelopmentCommand(command: string | undefined): command is DevelopmentCommand {
  return command === '--dev' || command === '--dev-strict';
}

export function developmentOptions(command: DevelopmentCommand) {
  const { values } = parseArgs({
    args: commandArguments(),
    options: {
      'database-url': { type: 'string' },
      'env-file': environmentFileOption,
      host: { type: 'boolean' },
      port: { type: 'string' },
      strict: { type: 'boolean' },
    },
  });
  const profile = command === '--dev-strict' || values.strict ? 'strict' : 'development';
  return {
    databaseUrl: values['database-url'],
    envFile: values['env-file'],
    listenOnAllInterfaces: values.host === true,
    port: values.port,
    profile,
  } as const;
}

async function readLocalEnv(envFile?: string) {
  const path = envFile === undefined
    ? new URL('../../.env', import.meta.url)
    : resolve(process.env.INIT_CWD || process.cwd(), envFile);
  const settings = new Map<string, string>();
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (envFile !== undefined) throw new Error('The specified .env file does not exist.');
    return settings;
  }

  for (const [index, raw] of contents.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const entry = /^([a-z_][a-z0-9_]*)\s*=\s*(.*)$/i.exec(line);
    if (!entry) throw new Error('Invalid .env entry at line ' + (index + 1) + '.');
    const [, key, value] = entry;
    if (value.startsWith("'") || value.startsWith('"')) {
      const quoted = /^(['"])(.*?)\1\s*(?:#.*)?$/.exec(value);
      if (!quoted) throw new Error('Invalid quoted .env value at line ' + (index + 1) + '.');
      settings.set(key.toUpperCase(), quoted[2]);
    } else {
      settings.set(key.toUpperCase(), value.replace(/\s+#.*$/, '').trimEnd());
    }
  }
  return settings;
}

export async function migrationDatabaseUrl() {
  const { values } = parseArgs({ args: commandArguments(), options: { 'env-file': environmentFileOption } });
  const envFile = values['env-file'];
  const settings = await readLocalEnv(envFile);
  const databaseUrl = settings.get('IM_DATABASE_URL') || (envFile === undefined ? process.env.IM_DATABASE_URL : undefined);
  if (!databaseUrl?.trim()) throw new Error('Set IM_DATABASE_URL before initializing the database.');
  return databaseUrl;
}

export function isLoopbackIp(host: string) {
  const family = isIP(host);
  if (family === 4) return host.startsWith('127.');
  if (family !== 6) return false;
  const address = new URL('http://[' + host + ']').hostname;
  return address === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(address);
}

export function parseFixtureAddress(address: string, minimumPort = 1, allowAllInterfaces = false) {
  const match = /^(?:\[([a-f0-9:]+)\]|([0-9.]+)):([0-9]+)$/i.exec(address);
  const host = match?.[1] || match?.[2] || '';
  const port = Number(match?.[3]);
  const validHost = isLoopbackIp(host) || (allowAllInterfaces && host === '0.0.0.0');
  if (!validHost || !Number.isInteger(port) || port < minimumPort || port > 65535) {
    throw new Error('IM_ADDR must use a numeric loopback address (or 0.0.0.0 with --host) and a valid port.');
  }
  return { host, port };
}

function validateFixtureDatabase(databaseUrl: string) {
  const url = URL.parse(databaseUrl);
  if (url && (url.protocol === 'postgres:' || url.protocol === 'postgresql:')) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (host.toLowerCase() === 'localhost' || isLoopbackIp(host)) return;
  }
  throw new Error('The fixture service requires a loopback PostgreSQL URL.');
}

function isPortOccupied(host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ host, port, timeout: 3000 });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
  });
}

async function readFixtureHealth(endpoint: URL, app: string) {
  try {
    const response = await fetch(new URL('healthz', endpoint), { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (!response.ok || response.headers.get('X-IM-Backend') !== 'NestJS') return;
    const { data } = await response.json();
    if (data?.service === 'black-hole-im' && data.app_id === app && data.fixture_mode === true && data.status === 'ok') {
      return data;
    }
  } catch {
    // A listener that fails the health check still owns the port.
  }
}

async function localCloudContentKey() {
  const directory = new URL('../build/', import.meta.url);
  const file = new URL('cloud-content.key', directory);
  const temporary = new URL('cloud-key-' + randomBytes(16).toString('hex'), directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await writeFile(temporary, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  try {
    await link(temporary, file).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    return (await readFile(file, 'utf8')).trim();
  } finally {
    await unlink(temporary);
  }
}

export async function configureLocalApi(command: DevelopmentCommand) {
  const { databaseUrl, envFile, listenOnAllInterfaces, port, profile } = developmentOptions(command);
  const settings = await readLocalEnv(envFile);
  const setting = (key: string) => process.env[key] || settings.get(key);
  const database = databaseUrl || settings.get('IM_DATABASE_URL') || process.env.IM_DATABASE_URL
    || 'postgresql://imdev:imdev_local_only@127.0.0.1:55432/black_hole_im?sslmode=disable';
  validateFixtureDatabase(database);
  if (port !== undefined && (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error('--port must be between 1 and 65535.');
  }
  const configuredAddress = port === undefined ? setting('IM_ADDR') || '127.0.0.1:8080' : '127.0.0.1:' + port;
  const { host, port: listenPort } = parseFixtureAddress(configuredAddress, 1, listenOnAllInterfaces);
  const address = listenOnAllInterfaces ? '0.0.0.0:' + listenPort : configuredAddress;
  const application = setting('IM_APP_ID') || 'local';
  const fixtures = setting('IM_DEV_FIXTURES') || '1';
  if (fixtures !== '1') throw new Error('This launcher requires IM_DEV_FIXTURES=1.');

  const probeHost = listenOnAllInterfaces ? '127.0.0.1' : host;
  if (await isPortOccupied(probeHost, listenPort)) {
    const endpoint = new URL('http://' + (listenOnAllInterfaces ? '127.0.0.1:' + listenPort : address) + '/');
    const health = await readFixtureHealth(endpoint, application);
    if (!health) throw new Error('The address ' + address + ' is occupied by another listener. Stop it or use --port.');
    if (health.fixture_profile !== profile) {
      throw new Error('Black Hole IM is already running on ' + address + ' with a different fixture profile. Stop it or use --port.');
    }
    if (databaseUrl !== undefined || envFile !== undefined) {
      throw new Error('Black Hole IM is already running on ' + address + '. Stop it or use --port to apply a different configuration.');
    }
    if (listenOnAllInterfaces) {
      throw new Error('Black Hole IM is already running on port ' + listenPort + '. To run it in this terminal, press Ctrl+C in the original terminal or use --port.');
    }
    console.log('Black Hole IM is already running and healthy at %s', endpoint.href);
    return false;
  }

  for (const key of [
    'IM_DEV_SMS_CODE', 'IM_DEV_RECOVERY_MAIL_CODE', 'IM_ANDROID_PUSH_PROVIDERS', 'IM_PUSH_ENVIRONMENT',
    'IM_SERVICE_ADMIN_USER', 'IM_SERVICE_ADMIN_PASSWORD_HASH', 'IM_SERVICE_CONFIG_KEY',
    'IM_SERVICE_ADMIN_ORIGIN', 'IM_SERVICE_CONFIG_TEST_DESTINATIONS', 'IM_OPENAPI_FILE',
    'IM_ADMIN_ORIGIN', 'IM_ADMIN_OIDC_ISSUER', 'IM_ADMIN_OIDC_CLIENT_ID', 'IM_ADMIN_OIDC_CLIENT_SECRET',
    'IM_MEDIA_ORIGIN', 'IM_CALLS_URL', 'IM_CALLS_INTERNAL_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET',
  ]) {
    const value = setting(key);
    if (value) process.env[key] = value;
  }
  process.env.IM_DATABASE_URL = database;
  process.env.IM_ADDR = address;
  process.env.IM_APP_ID = application;
  process.env.IM_DEV_FIXTURES = fixtures;
  process.env.IM_SIGNING_KEY = setting('IM_SIGNING_KEY') || randomBytes(32).toString('hex');
  process.env.IM_CLOUD_CONTENT_KEY = setting('IM_CLOUD_CONTENT_KEY') || await localCloudContentKey();
  return true;
}
