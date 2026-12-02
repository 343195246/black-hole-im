const { DatabaseSync } = require('node:sqlite');

const mediaBudget = 128 * 1024 * 1024;
const mediaLifetime = 7 * 86400000;
const mediaEntryLimit = 4 * 1024 * 1024 + 16;

const cachedConversation = row => row.encryption_mode === 'CLOUD' || row.crypto_protocol === 'MLS_1';
const cachedMessage = row => row.encryption_mode === 'CLOUD' ||
  row.encryption_mode === 'E2EE' && row.protocol_version === 2;

function chatCache(filename, storage) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout=1000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS cache (
      owner TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
      data BLOB NOT NULL, used INTEGER NOT NULL, size INTEGER NOT NULL,
      PRIMARY KEY(owner, kind, key)
    );
    CREATE INDEX IF NOT EXISTS cache_eviction ON cache(kind, owner, used);
  `);
  const read = db.prepare('SELECT data FROM cache WHERE owner=? AND kind=? AND key=?');
  const write = db.prepare('INSERT OR REPLACE INTO cache VALUES (?, ?, ?, ?, ?, ?)');
  const remove = db.prepare('DELETE FROM cache WHERE owner=? AND kind=? AND key=?');
  const clearKind = db.prepare('DELETE FROM cache WHERE owner=? AND kind=?');
  const removeMediaPrefix = db.prepare("DELETE FROM cache WHERE owner=? AND kind='media' AND substr(key, 1, length(?))=?");
  const pruneExpiredMedia = db.prepare("DELETE FROM cache WHERE kind='media' AND used<?");
  pruneExpiredMedia.run(Date.now() - mediaLifetime);
  const get = (owner, kind, key) => {
    const row = read.get(owner, kind, key);
    if (!row) return null;
    return JSON.parse(storage.decryptString(Buffer.from(row.data)));
  };
  const put = (owner, kind, key, value) => {
    const data = storage.encryptString(JSON.stringify(value));
    write.run(owner, kind, key, data, Date.now(), data.length);
  };
  const transaction = work => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const invalidate = (owner, conversationId) => {
    remove.run(owner, 'history', conversationId);
    const prefix = conversationId + '|';
    removeMediaPrefix.run(owner, prefix, prefix);
  };
  const storeHistory = (owner, conversationId, rows) => {
    const items = [];
    let bytes = 0;
    for (const row of rows.slice(0, 50)) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > 768 * 1024) break;
      items.push(row);
    }
    put(owner, 'history', conversationId, { items, next_before_seq: null });
  };
  const removeMessage = (owner, conversationId, messageId, recall) => {
    const prefix = conversationId + '|' + messageId + '|';
    removeMediaPrefix.run(owner, prefix, prefix);
    const page = get(owner, 'history', conversationId);
    if (!page) return;
    const items = page.items.flatMap(row => {
      if (row.message_id !== messageId) return [row];
      if (!recall) return [];
      const { fixture_text, fixture_attachment, cached_attachment, attachment_ids, ...tombstone } = row;
      return [{ ...tombstone, content_state: 'RECALLED' }];
    });
    put(owner, 'history', conversationId, { ...page, items });
  };
  return {
    close: () => db.close(),
    session: origin => get(origin, 'session', ''),
    saveSession(origin, value) {
      if (value) put(origin, 'session', '', value);
      else remove.run(origin, 'session', '');
    },
    clear(owner) {
      db.prepare('DELETE FROM cache WHERE owner=?').run(owner);
    },
    conversations(owner) {
      const page = get(owner, 'list', '') ?? { items: [], next_page_token: null };
      const labels = new Map((get(owner, 'contacts', '') ?? []).map(row => [row.user_id, row.name]));
      return { ...page, items: page.items.map(row => ({
        ...row, peer_username: labels.get(row.peer_user_id) ?? row.peer_username,
      })) };
    },
    saveContacts(owner, rows) {
      put(owner, 'contacts', '', rows.map(row => ({ user_id: row.user_id, name: row.display_name || row.username })));
    },
    saveConversations(owner, page) {
      put(owner, 'list', '', { items: page.items.filter(cachedConversation), next_page_token: null });
    },
    history: (owner, conversationId) => get(owner, 'history', conversationId),
    saveHistory(owner, conversationId, page) {
      transaction(() => {
        storeHistory(owner, conversationId, page.items);
        db.prepare(`DELETE FROM cache WHERE owner=? AND kind='history' AND key IN (
          SELECT key FROM cache WHERE owner=? AND kind='history' ORDER BY used DESC LIMIT -1 OFFSET 100)`).run(owner, owner);
      });
    },
    invalidate(owner, conversationId) {
      transaction(() => {
        invalidate(owner, conversationId);
        const page = get(owner, 'list', '');
        if (page) put(owner, 'list', '', { ...page, items: page.items.filter(row => row.conversation_id !== conversationId) });
      });
    },
    removeMessage: (owner, conversationId, messageId, recall) =>
      transaction(() => removeMessage(owner, conversationId, messageId, recall)),
    reset(owner) {
      transaction(() => {
        for (const kind of ['history', 'media', 'sync', 'list']) clearKind.run(owner, kind);
      });
    },
    checkpoint: owner => get(owner, 'sync', ''),
    sync(owner, state, reset) {
      transaction(() => {
        if (reset) {
          clearKind.run(owner, 'history');
          clearKind.run(owner, 'media');
        }
        const list = get(owner, 'list', '')?.items ?? [];
        const labels = new Map(list.map(row => [row.conversation_id, row.peer_username]));
        const retained = state.conversations.filter(cachedConversation).slice(0, 500);
        if (reset || state.events.some(item => item.event === 'conversation.updated')) {
          put(owner, 'list', '', { items: retained.map(row => ({
            ...row, peer_username: row.peer_username ?? labels.get(row.conversation_id),
          })), next_page_token: null });
        }
        for (const { event, data } of state.events) {
          if (event === 'block.updated') remove.run(owner, 'media', 'profile|' + data.user_id);
          const conversation = data.conversation_id;
          if (event === 'conversation.updated' && data.visible === false) {
            invalidate(owner, conversation);
          } else if (['message.receive', 'message.edited', 'message.recall', 'message.view_deleted'].includes(event)) {
            if (event === 'message.recall' || event === 'message.view_deleted') {
              removeMessage(owner, conversation, data.message_id, event === 'message.recall');
              continue;
            }
            const page = get(owner, 'history', conversation);
            if (!page) continue;
            const rows = page.items.filter(row => row.message_id !== data.message_id);
            if (cachedMessage(data)) rows.push(data);
            // Keep the newest bounded history window even when pages replay.
            rows.sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? 1 : -1);
            storeHistory(owner, conversation, rows);
          }
        }
        // The encrypted history pages already contain the applied changes.
        put(owner, 'sync', '', { ...state, conversations: retained, events: [] });
      });
    },
    media(owner, key) {
      const row = db.prepare("SELECT data FROM cache WHERE owner=? AND kind='media' AND key=? AND used>=?")
        .get(owner, key, Date.now() - mediaLifetime);
      if (!row) return null;
      db.prepare("UPDATE cache SET used=? WHERE owner=? AND kind='media' AND key=?").run(Date.now(), owner, key);
      return Buffer.from(row.data);
    },
    saveMedia(owner, key, bytes) {
      if (bytes.length > mediaEntryLimit) return;
      transaction(() => {
        const now = Date.now();
        write.run(owner, 'media', key, bytes, now, bytes.length);
        pruneExpiredMedia.run(now - mediaLifetime);
        db.prepare(`DELETE FROM cache WHERE kind='media' AND rowid IN (
          SELECT rowid FROM (SELECT rowid, sum(size) OVER (ORDER BY used DESC, rowid DESC) AS total
          FROM cache WHERE kind='media') WHERE total>?)`).run(mediaBudget);
      });
    },
    removeMedia: (owner, key) => remove.run(owner, 'media', key),
    clearMedia(owner) {
      clearKind.run(owner, 'media');
      db.exec('VACUUM');
    },
    profile(owner, key) {
      const bytes = this.media(owner, 'profile|' + key);
      return bytes ? JSON.parse(storage.decryptString(bytes)) : null;
    },
    saveProfile(owner, key, value) {
      this.saveMedia(owner, 'profile|' + key, storage.encryptString(JSON.stringify(value)));
    },
    removeProfile: (owner, key) => remove.run(owner, 'media', 'profile|' + key),
  };
}

module.exports = { chatCache };
