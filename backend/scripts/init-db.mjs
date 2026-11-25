import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const directory = new URL('../migrations/', import.meta.url);

async function loadMigrations() {
  const files = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.filter(entry => entry.isFile() && entry.name.endsWith('.sql')).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const name = entry.name;
    const content = (await readFile(new URL(name, directory), 'utf8')).replaceAll('\r\n', '\n');
    const wrapper = /^\s*BEGIN\s*;\s*([\s\S]*?)\s*COMMIT\s*;\s*$/i.exec(content);
    if (!wrapper) throw new Error(name + ' must have a BEGIN/COMMIT wrapper.');
    files.push({ name, sha256: createHash('sha256').update(content).digest('hex'), sql: wrapper[1] });
  }
  if (!files.length) throw new Error('No SQL migrations found.');
  return files;
}

async function connect(url) {
  const client = new pg.Client({
    connectionString: url.toString(), connectionTimeoutMillis: 10000, statement_timeout: 300000,
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}

async function connectDatabase(url, name) {
  try {
    return await connect(url);
  } catch (error) {
    if (error.code !== '3D000') throw error;
  }
  const maintenance = new URL(url);
  maintenance.pathname = '/postgres';
  const admin = await connect(maintenance);
  try {
    await admin.query('CREATE DATABASE ' + admin.escapeIdentifier(name));
  } catch (error) {
    if (error.code === '42501') {
      throw new Error('Target database does not exist. Grant CREATEDB to the configured role or have an administrator create the empty database.');
    }
    // PostgreSQL can report either a duplicate database or a unique catalog collision.
    if (error.code !== '42P04' && error.code !== '23505') throw error;
  } finally {
    await admin.end();
  }
  return connect(url);
}

async function initialize() {
  let url, name;
  try {
    url = new URL(process.env.IM_DATABASE_URL || '');
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error();
    name = decodeURIComponent(url.pathname.slice(1));
    if (!name) throw new Error();
  } catch {
    throw new Error('Invalid IM_DATABASE_URL. Specify the target database in a PostgreSQL connection URL.');
  }

  const files = await loadMigrations();
  const client = await connectDatabase(url, name);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [0x426c61636b48494dn]);
    const { rows: [existing] } = await client.query(`SELECT to_regnamespace('im') IS NOT NULL AS schema,
      to_regclass('im.schema_migrations') IS NOT NULL AS history`);
    if (existing.history) {
      const { rows } = await client.query('SELECT name,sha256 FROM im.schema_migrations ORDER BY name COLLATE "C"');
      if (rows.length !== files.length || rows.some((row, i) => row.name !== files[i].name || row.sha256 !== files[i].sha256)) {
        throw new Error('Existing migration history differs from the SQL files. No changes applied.');
      }
      await client.query('COMMIT');
      console.log('Database %j is already initialized (%d migrations).', name, files.length);
      return;
    }
    if (existing.schema) {
      throw new Error('Schema im already exists without an initialization history. Use a new database or verify the existing schema with the migration guide.');
    }
    for (const file of files) {
      try {
        await client.query(file.sql);
      } catch (error) {
        throw new Error('Could not apply ' + file.name + ' (SQLSTATE ' + (error.code || 'unavailable') + ').');
      }
    }
    await client.query(`CREATE TABLE im.schema_migrations (
      name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const file of files) {
      await client.query('INSERT INTO im.schema_migrations (name,sha256) VALUES ($1,$2)', [file.name, file.sha256]);
    }
    await client.query('COMMIT');
    console.log('Initialized database %j with %d migrations.', name, files.length);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

initialize().catch(error => {
  if (error.code === '28P01' || error.code === '28000') {
    console.error('PostgreSQL rejected authentication. Check the username and password in .env.');
  } else if (error.code) {
    console.error('Database initialization failed. Check the database settings (code %s).', error.code);
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
});
