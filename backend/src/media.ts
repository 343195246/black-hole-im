import { Injectable, Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, stat, unlink } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Database, FixtureConfig, Tokens, fail, first, identifier, invalid, missing,
  newId, nowSeconds, required, sqlState, type Principal,
} from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { loadMessage } from './projections.js';
import { Social, SocialModule } from './social.js';

const bytesLimit = 101_000_000;
const storage = fileURLToPath(new URL('../build/local-media/', import.meta.url));
type Upload = {
  id: string; ciphertext_size: string; ciphertext_sha256: Buffer;
  state: string; object_version_id: string | null; expires_at: Date;
};
type Ticket = { id: string; session: string; app: string; expires: number };
const expired = () => fail(410, 'UPLOAD_EXPIRED', 'Upload expired.');
const conflict = () => fail(409, 'STATE_CONFLICT', 'Attachment version unavailable.');

@Injectable()
export class Media implements OnApplicationBootstrap, OnModuleDestroy {
  private cleanupTimer?: NodeJS.Timeout;
  private cleanupTask?: Promise<void>;
  constructor(
    private readonly db: Database, private readonly config: FixtureConfig, private readonly tokens: Tokens,
    private readonly identity: Identity, private readonly social: Social,
  ) {}

  onApplicationBootstrap() {
    const cleanup = () => {
      if (this.cleanupTask) return;
      this.cleanupTask = this.reap().catch(() => {
        console.error('Local attachment cleanup failed.');
      }).finally(() => { this.cleanupTask = undefined; });
    };
    cleanup();
    this.cleanupTimer = setInterval(cleanup, 3600000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.cleanupTimer);
    await this.cleanupTask;
  }

  private async reap() {
    const app = this.config.app;
    await this.db.mutate(async tx => {
      const { rows } = await tx.query<{ id: string }>(`
        SELECT id FROM im.message_attachments
        WHERE app_id=$1 AND message_id IS NULL AND expires_at<=now()
          AND object_key=id AND id ~ '^att_[0-9a-f]{32}$'
        ORDER BY expires_at LIMIT 100`, [app]);
      for (const row of rows) {
        await unlink(this.filename(row.id)).catch(error => {
          if (sqlState(error) !== 'ENOENT') throw error;
        });
        await tx.query('DELETE FROM im.message_attachments WHERE app_id=$1 AND id=$2', [app, row.id]);
      }
    });
  }

  private url(origin: string, type: 'upload' | 'download', id: string, p: Principal, seconds: number) {
    const expires = nowSeconds() + seconds;
    const ticket = this.tokens.seal('media:' + type, { id, session: p.session_id, app: this.config.app, expires });
    return { url: origin + '/v1/media/blob/' + type + '/' + ticket, expires_at: new Date(expires * 1000) };
  }

  private async principal(type: 'upload' | 'download', value: string) {
    const ticket = this.tokens.unseal<Ticket>('media:' + type, value);
    if (!ticket || ticket.app !== this.config.app || ticket.expires <= nowSeconds()) throw missing();
    return { id: ticket.id, principal: await this.identity.sessionPrincipal(this.db.pool, ticket.session) };
  }

  private filename(id: string) {
    return join(storage, id);
  }

  private uploadRow(p: Principal, id: string) {
    return required<Upload>(this.db.pool, `
      SELECT id,ciphertext_size,ciphertext_sha256,state,object_version_id,expires_at
      FROM im.message_attachments WHERE app_id=$1 AND id=$2 AND uploader_device_id=$3`,
    [this.config.app, id, p.device_id]);
  }

  async create(p: Principal, origin: string, conversation: string, size: number, checksum: string) {
    if (size > bytesLimit) throw fail(413, 'PAYLOAD_TOO_LARGE', 'Attachment too large.');
    if (size < 1 || !identifier.test(conversation) || !/^[a-f0-9]{64}$/.test(checksum)) throw invalid();
    const app = this.config.app;
    const id = newId('att');
    await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const { peer } = await required<{ peer: string }>(tx, `
        SELECT CASE WHEN user_low_id=$3 THEN user_high_id ELSE user_low_id END AS peer
        FROM im.conversations WHERE app_id=$1 AND id=$2 AND kind='DIRECT' AND $3 IN (user_low_id,user_high_id)`,
      [app, conversation, p.user_id]);
      await this.social.assertFriends(tx, p.user_id, peer);
      await tx.query(`INSERT INTO im.message_attachments
        (app_id,id,conversation_id,uploader_device_id,object_key,ciphertext_size,ciphertext_sha256,state,expires_at)
        VALUES($1,$2,$3,$4,$2,$5,$6,'UPLOADING',now()+interval '24 hours')`,
      [app, id, conversation, p.device_id, size, Buffer.from(checksum, 'hex')]);
    });
    const { url, expires_at } = this.url(origin, 'upload', id, p, 900);
    return { attachment_id: id, upload_url: url, expires_at, required_headers: { 'Content-Type': 'application/octet-stream' } };
  }

  async upload(token: string, req: IncomingMessage) {
    const { id, principal } = await this.principal('upload', token);
    const row = await this.uploadRow(principal, id);
    if (row.expires_at.getTime() <= Date.now() || row.state === 'EXPIRED') throw expired();
    const expected = Number(row.ciphertext_size);
    if (req.headers['content-length'] !== undefined && req.headers['content-length'] !== String(expected)) throw invalid();
    await mkdir(storage, { recursive: true, mode: 0o700 });
    const temporary = this.filename(newId('partial'));
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        const hash = createHash('sha256');
        let length = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          length += chunk.length;
          if (length > expected) throw fail(413, 'PAYLOAD_TOO_LARGE', 'Attachment too large.');
          hash.update(chunk);
          await file.writeFile(chunk);
        }
        if (length !== expected || !hash.digest().equals(row.ciphertext_sha256)) throw invalid();
        await file.sync();
      } finally {
        await file.close();
      }
      await this.db.mutate(async tx => {
        await this.identity.sessionPrincipal(tx, principal.session_id);
        await required(tx, `SELECT id FROM im.message_attachments
          WHERE app_id=$1 AND id=$2 AND uploader_device_id=$3 AND expires_at>now() AND state<>'EXPIRED'`,
        [this.config.app, id, principal.device_id]);
        try {
          await link(temporary, this.filename(id));
        } catch (error) {
          if (sqlState(error) !== 'EEXIST') throw error;
        }
      });
      return id;
    } finally {
      await unlink(temporary).catch(error => {
        if (sqlState(error) !== 'ENOENT') throw error;
      });
    }
  }

  async complete(p: Principal, id: string, version: string) {
    const row = await this.uploadRow(p, id);
    if (version !== row.id || (row.object_version_id && row.object_version_id !== version)) throw conflict();
    if (row.state !== 'READY') {
      if (row.expires_at.getTime() <= Date.now() || row.state === 'EXPIRED') throw expired();
      const file = await stat(this.filename(id)).catch(error => {
        if (sqlState(error) !== 'ENOENT') throw error;
        throw conflict();
      });
      if (file.size !== Number(row.ciphertext_size)) throw conflict();
      await this.db.mutate(async tx => {
        await this.identity.sessionPrincipal(tx, p.session_id);
        const updated = await tx.query(`UPDATE im.message_attachments SET state='READY',object_version_id=$4
          WHERE app_id=$1 AND id=$2 AND uploader_device_id=$3 AND
            ((state='UPLOADING' AND expires_at>now()) OR (state='READY' AND object_version_id=$4))`,
        [this.config.app, id, p.device_id, version]);
        if (!updated.rowCount) throw expired();
      });
    }
    return { attachment_id: id, state: 'READY' };
  }

  private async authorizedObject(p: Principal, id: string) {
    const app = this.config.app;
    const object = await first<{ message_id: string; ciphertext_size: string }>(this.db.pool, `
      SELECT message_id,ciphertext_size FROM im.message_attachments
      WHERE app_id=$1 AND id=$2 AND state='READY' AND object_version_id=id AND message_id IS NOT NULL`, [app, id]);
    if (!object) throw missing();
    const message = await loadMessage(this.db.pool, app, p, object.message_id);
    if (!message || !['AVAILABLE', 'LOCAL_ONLY'].includes(message.content_state)) throw missing();
    return object;
  }

  async download(p: Principal, origin: string, id: string) {
    await this.authorizedObject(p, id);
    const { url, expires_at } = this.url(origin, 'download', id, p, 60);
    return { download_url: url, expires_at };
  }

  async read(token: string) {
    const { id, principal } = await this.principal('download', token);
    const { ciphertext_size: size } = await this.authorizedObject(principal, id);
    const filename = this.filename(id);
    await stat(filename).catch(error => {
      if (sqlState(error) !== 'ENOENT') throw error;
      throw missing();
    });
    return { stream: createReadStream(filename), size };
  }
}

@Module({ imports: [IdentityModule, SocialModule], providers: [Media], exports: [Media] })
export class MediaModule {}
