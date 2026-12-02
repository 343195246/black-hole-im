import { Injectable, Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, stat, unlink } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ApiError, Database, FixtureConfig, Tokens, fail, first, identifier, invalid, missing,
  newId, nowSeconds, required, sqlState, type Principal, type Queryable,
} from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { MediaStore } from './media-store.js';
import { loadMessage } from './projections.js';
import { assertRoomPublisher, conversationAccess, counterpart } from './room-access.js';
import { Social, SocialModule } from './social.js';
import { ServiceConfigAdmin, ServiceConfigModule } from './service-config.js';

const bytesLimit = 101_000_000;
const storage = fileURLToPath(new URL('../build/local-media/', import.meta.url));
type Upload = {
  id: string; ciphertext_size: string; ciphertext_sha256: Buffer;
  state: string; object_version_id: string | null; expires_at: Date;
  object_key: string; storage_revision: number | null;
};
type Ticket = { id: string; session: string; app: string; expires: number; preview?: boolean };
const expired = () => fail(410, 'UPLOAD_EXPIRED', 'Upload expired.');
const conflict = () => fail(409, 'STATE_CONFLICT', 'Attachment version unavailable.');

@Injectable()
export class Media implements OnApplicationBootstrap, OnModuleDestroy {
  private cleanupTimer?: NodeJS.Timeout;
  private cleanupTask?: Promise<void>;
  constructor(
    private readonly db: Database, private readonly config: FixtureConfig, private readonly tokens: Tokens,
    private readonly identity: Identity, private readonly social: Social, private readonly serviceConfig: ServiceConfigAdmin,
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
    const rows = await this.db.mutate(async tx => {
      await tx.query("DELETE FROM im.media_forwards WHERE app_id=$1 AND message_id IS NULL AND expires_at<=now()", [app]);
      const selected = await tx.query<{ id: string }>(`
        SELECT a.id FROM im.message_attachments a
        WHERE a.app_id=$1 AND a.message_id IS NULL
          AND a.expires_at<=now()-CASE WHEN a.storage_revision IS NULL THEN interval '0' ELSE interval '2 minutes' END
          AND (a.storage_revision IS NOT NULL OR (a.object_key=a.id AND a.id ~ '^att_[0-9a-f]{32}$'))
          AND NOT EXISTS (SELECT 1 FROM im.attachment_backup_holds h WHERE h.app_id=a.app_id AND h.attachment_id=a.id)
        ORDER BY a.expires_at LIMIT 100 FOR UPDATE OF a SKIP LOCKED`, [app]);
      if (!selected.rows.length) return [];
      // Lock the attachment first, then recheck holds in a fresh statement before fencing it off.
      const expired = await tx.query<{ id: string; object_key: string; storage_revision: number | null }>(`
        UPDATE im.message_attachments a SET state='EXPIRED'
        WHERE a.app_id=$1 AND a.id=ANY($2::text[])
          AND NOT EXISTS (SELECT 1 FROM im.attachment_backup_holds h WHERE h.app_id=a.app_id AND h.attachment_id=a.id)
        RETURNING a.id,a.object_key,a.storage_revision`, [app, selected.rows.map(row => row.id)]);
      return expired.rows;
    });
    for (const row of rows) {
      try {
        if (row.storage_revision === null) {
          await unlink(this.filename(row.id)).catch(error => {
            if (sqlState(error) !== 'ENOENT') throw error;
          });
        } else {
          const store = await this.store(row.storage_revision);
          if (!await store.removeUnbound(row.object_key)) continue;
        }
        await this.db.pool.query(`DELETE FROM im.message_attachments WHERE app_id=$1 AND id=$2
          AND message_id IS NULL AND state='EXPIRED'`, [app, row.id]);
      } catch {
        console.error('Attachment cleanup failed.');
      }
    }
  }

  private async store(revision: number) {
    const settings = await this.serviceConfig.attachmentStorage(this.db.pool, revision);
    if (!settings) throw fail(503, 'CONFIG_CREDENTIAL_UNAVAILABLE', 'The attachment storage is unavailable.');
    return new MediaStore(settings.settings, settings.credential);
  }

  private url(origin: string, type: 'upload' | 'download', id: string, p: Principal, seconds: number, preview = false) {
    const expires = nowSeconds() + seconds;
    const ticket = this.tokens.seal('media:' + type, { id, session: p.session_id, app: this.config.app, expires, ...(preview && { preview }) });
    return { url: origin + '/v1/media/blob/' + type + '/' + ticket, expires_at: new Date(expires * 1000) };
  }

  private async principal(type: 'upload' | 'download', value: string) {
    const ticket = this.tokens.unseal<Ticket>('media:' + type, value);
    if (!ticket || ticket.app !== this.config.app || ticket.expires <= nowSeconds()) throw missing();
    return { id: ticket.id, preview: ticket.preview === true, principal: await this.identity.sessionPrincipal(this.db.pool, ticket.session) };
  }

  private filename(id: string) {
    return join(storage, id);
  }

  private async uploadRow(p: Principal, id: string, q: Queryable = this.db.pool) {
    const row = await required<Upload & { conversation_id: string }>(q, `
      SELECT id,conversation_id,ciphertext_size,ciphertext_sha256,state,object_version_id,expires_at,object_key,storage_revision
      FROM im.message_attachments WHERE app_id=$1 AND id=$2 AND uploader_device_id=$3`,
    [this.config.app, id, p.device_id]);
    assertRoomPublisher(await conversationAccess(q, this.config.app, p, row.conversation_id));
    return row;
  }

  async create(p: Principal, origin: string, conversation: string, size: number, checksum: string) {
    if (size > bytesLimit) throw fail(413, 'PAYLOAD_TOO_LARGE', 'Attachment too large.');
    if (size < 1 || !identifier.test(conversation) || !/^[a-f0-9]{64}$/.test(checksum)) throw invalid();
    const app = this.config.app;
    const id = newId('att');
    await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const room = await conversationAccess(tx, app, p, conversation);
      if (room.kind === 'DIRECT') await this.social.assertFriends(tx, p.user_id, counterpart(room, p.user_id));
      else assertRoomPublisher(room);
      const provider = await this.serviceConfig.attachmentStorage(tx);
      const objectKey = provider ? 'black-hole-im/attachments/' + id : id;
      await tx.query(`INSERT INTO im.message_attachments
        (app_id,id,conversation_id,uploader_device_id,object_key,ciphertext_size,ciphertext_sha256,state,expires_at,storage_revision)
        VALUES($1,$2,$3,$4,$5,$6,$7,'UPLOADING',now()+interval '24 hours',$8)`,
      [app, id, conversation, p.device_id, objectKey, size, Buffer.from(checksum, 'hex'), provider?.revision ?? null]);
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
      if (row.storage_revision !== null) {
        const store = await this.store(row.storage_revision);
        const current = await this.uploadRow(principal, id);
        await this.identity.sessionPrincipal(this.db.pool, principal.session_id);
        if (current.expires_at.getTime() <= Date.now() || current.state === 'EXPIRED') throw expired();
        return current.object_version_id ?? await store.upload(row.object_key, temporary, expected);
      }
      await this.db.mutate(async tx => {
        await this.identity.sessionPrincipal(tx, principal.session_id);
        const current = await this.uploadRow(principal, id, tx);
        if (current.expires_at.getTime() <= Date.now() || current.state === 'EXPIRED') throw expired();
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
    if (!version.trim() || version.length > 1024 || /[\p{Cc}]/u.test(version) || version.trim().toLowerCase() === 'null') throw invalid();
    if ((row.storage_revision === null && version !== row.id) || (row.object_version_id && row.object_version_id !== version)) throw conflict();
    if (row.state !== 'READY') {
      if (row.expires_at.getTime() <= Date.now() || row.state === 'EXPIRED') throw expired();
      if (row.storage_revision === null) {
        const file = await stat(this.filename(id)).catch(error => {
          if (sqlState(error) !== 'ENOENT') throw error;
          throw conflict();
        });
        if (file.size !== Number(row.ciphertext_size)) throw conflict();
      } else {
        const store = await this.store(row.storage_revision);
        const object = await store.read(row.object_key, version).catch(error => {
          if (error instanceof ApiError && error.status === 404) throw conflict();
          throw error;
        });
        const expected = Number(row.ciphertext_size);
        const hash = createHash('sha256');
        let received = 0;
        try {
          if (object.length !== expected) throw conflict();
          for await (const chunk of object.body) {
            received += chunk.length;
            if (received > expected) throw conflict();
            hash.update(chunk);
          }
          if (received !== expected || !hash.digest().equals(row.ciphertext_sha256)) {
            throw fail(400, 'UPLOAD_INTEGRITY_MISMATCH', 'Attachment integrity check failed.');
          }
        } finally {
          object.body.destroy();
        }
      }
      await this.db.mutate(async tx => {
        await this.identity.sessionPrincipal(tx, p.session_id);
        assertRoomPublisher(await conversationAccess(tx, this.config.app, p, row.conversation_id));
        const updated = await tx.query(`UPDATE im.message_attachments SET state='READY',object_version_id=$4
          WHERE app_id=$1 AND id=$2 AND uploader_device_id=$3 AND
            ((state='UPLOADING' AND expires_at>now()) OR (state='READY' AND object_version_id=$4))`,
        [this.config.app, id, p.device_id, version]);
        if (!updated.rowCount) {
          const current = await first<Upload>(tx, 'SELECT state,object_version_id FROM im.message_attachments WHERE app_id=$1 AND id=$2',
            [this.config.app, id]);
          if (current?.state === 'READY') throw conflict();
          throw expired();
        }
      });
    }
    return { attachment_id: id, state: 'READY' };
  }

  private async authorizedObject(p: Principal, id: string, preview: boolean) {
    const app = this.config.app;
    const object = await first<Pick<Upload, 'ciphertext_size' | 'object_key' | 'storage_revision'> &
      { message_id: string; object_version_id: string }>(this.db.pool, `
      SELECT b.message_id,a.ciphertext_size,a.object_key,a.storage_revision,a.object_version_id
      FROM im.bound_media b JOIN im.message_attachments a ON a.app_id=b.app_id AND a.id=b.stored_attachment_id
      WHERE b.app_id=$1 AND b.id=$2 AND a.state='READY' AND a.object_version_id IS NOT NULL
        AND (a.storage_revision IS NOT NULL OR a.object_version_id=a.id)`, [app, id]);
    if (!object) throw missing();
    const message = await loadMessage(this.db.pool, app, p, object.message_id);
    if (!message || !['AVAILABLE', 'LOCAL_ONLY'].includes(message.content_state)) throw missing();
    if (!preview && !message.media_allow_download) throw fail(403, 'MEDIA_DOWNLOAD_FORBIDDEN', 'Downloading media is disabled.');
    return object;
  }

  async download(p: Principal, origin: string, id: string, preview = false) {
    await this.authorizedObject(p, id, preview);
    const { url, expires_at } = this.url(origin, 'download', id, p, 60, preview);
    return { download_url: url, expires_at };
  }

  async read(token: string, requestedRange?: string) {
    const { id, preview, principal } = await this.principal('download', token);
    const { ciphertext_size, object_key, object_version_id, storage_revision } = await this.authorizedObject(principal, id, preview);
    const size = Number(ciphertext_size);
    let range;
    if (requestedRange !== undefined) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(requestedRange);
      const first = Number(match?.[1]);
      const last = Number(match?.[2]);
      const start = match?.[1] ? first : Math.max(0, size - last);
      const end = match?.[1] && match[2] ? Math.min(last, size - 1) : size - 1;
      if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
          !Number.isSafeInteger(start) || start >= size || end < start || (!match[1] && last === 0)) return { size };
      range = { start, end };
    }
    const length = range ? range.end - range.start + 1 : size;
    if (storage_revision !== null) {
      const store = await this.store(storage_revision);
      const contentRange = range ? `bytes ${range.start}-${range.end}/${size}` : undefined;
      const object = await store.read(object_key, object_version_id, contentRange);
      if (object.length !== length) {
        object.body.destroy();
        throw missing();
      }
      return { stream: object.body, size, length, range, preview };
    }
    const filename = this.filename(object_version_id);
    await stat(filename).catch(error => {
      if (sqlState(error) !== 'ENOENT') throw error;
      throw missing();
    });
    return { stream: createReadStream(filename, range), size, length, range, preview };
  }
}

@Module({ imports: [IdentityModule, SocialModule, ServiceConfigModule], providers: [Media], exports: [Media] })
export class MediaModule {}
