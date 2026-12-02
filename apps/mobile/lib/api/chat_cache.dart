import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:sqflite/sqflite.dart';

import 'im_api.dart' show JsonObject, resultItems;

class ChatCache {
  ChatCache(this.directory, this.origin);

  final Future<Directory> Function() directory;
  final String origin;
  final _secure = const FlutterSecureStorage(
    iOptions: IOSOptions(
      accessibility: KeychainAccessibility.unlocked_this_device,
    ),
  );
  final _cipher = AesGcm.with256bits();
  Future<Database>? _opening;
  Future<SecretKey>? _loadingKey;
  Future<void> _sessionWrites = Future.value();
  String get _sessionKey => 'blackhole-session:$origin';
  String get _keyName => 'blackhole-cloud-cache:$origin';

  Future<Database> _open() => _opening ??= (() async {
    final location = await directory();
    final db = await openDatabase(
      '${location.path}${Platform.pathSeparator}cloud-cache.sqlite',
      version: 1,
      onConfigure: (db) async {
        await db.execute('PRAGMA secure_delete=ON');
        await db.execute('PRAGMA foreign_keys=ON');
      },
      onCreate: (db, _) async {
        await db.execute('''
          CREATE TABLE cache (
            owner TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
            data BLOB NOT NULL, used INTEGER NOT NULL, size INTEGER NOT NULL,
            PRIMARY KEY(owner, kind, key)
          )
        ''');
        await db.execute(
          'CREATE INDEX cache_eviction ON cache(kind, owner, used)',
        );
        await db.execute('''
          CREATE TABLE media_parts (
            owner TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'media', key TEXT NOT NULL,
            part INTEGER NOT NULL, data BLOB NOT NULL,
            PRIMARY KEY(owner, kind, key, part),
            FOREIGN KEY(owner, kind, key) REFERENCES cache(owner, kind, key) ON DELETE CASCADE
          )
        ''');
      },
    );
    await db.delete(
      'cache',
      where: "kind='media' AND used<?",
      whereArgs: [
        DateTime.now().subtract(_mediaLifetime).millisecondsSinceEpoch,
      ],
    );
    return db;
  })();

  Future<SecretKey> _key() => _loadingKey ??= (() async {
    final stored = await _secure.read(key: _keyName);
    if (stored != null) return SecretKey(base64Decode(stored));
    final key = await _cipher.newSecretKey();
    await _secure.write(
      key: _keyName,
      value: base64Encode(await key.extractBytes()),
    );
    return key;
  })();

  Future<JsonObject?> session() async {
    final data = await _secure.read(key: _sessionKey);
    return data == null ? null : jsonDecode(data) as JsonObject;
  }

  Future<void> saveSession(JsonObject? session) =>
      _sessionWrites = _sessionWrites
          .catchError((Object _) {})
          .then(
            (_) => session == null
                ? _secure.delete(key: _sessionKey)
                : _secure.write(key: _sessionKey, value: jsonEncode(session)),
          );

  Future<void> close() async {
    final db = await _opening;
    await db?.close();
  }

  Future<JsonObject?> _get(
    DatabaseExecutor db,
    String owner,
    String kind, [
    String key = '',
  ]) async {
    final rows = await db.query(
      'cache',
      columns: ['data'],
      where: 'owner=? AND kind=? AND key=?',
      whereArgs: [owner, kind, key],
    );
    if (rows.isEmpty) return null;
    return _openValue(owner, kind, key, rows.single['data'] as Uint8List);
  }

  Future<JsonObject> _openValue(
    String owner,
    String kind,
    String key,
    Uint8List bytes,
  ) async {
    final value = await _cipher.decrypt(
      SecretBox.fromConcatenation(bytes, nonceLength: 12, macLength: 16),
      secretKey: await _key(),
      aad: utf8.encode(jsonEncode([owner, kind, key])),
    );
    return jsonDecode(utf8.decode(value)) as JsonObject;
  }

  Future<void> _put(
    DatabaseExecutor db,
    String owner,
    String kind,
    String key,
    JsonObject data,
  ) async {
    await _write(
      db,
      owner,
      kind,
      key,
      await _sealValue(owner, kind, key, data),
    );
  }

  Future<Uint8List> _sealValue(
    String owner,
    String kind,
    String key,
    JsonObject data,
  ) async {
    final box = await _cipher.encrypt(
      utf8.encode(jsonEncode(data)),
      secretKey: await _key(),
      aad: utf8.encode(jsonEncode([owner, kind, key])),
    );
    return box.concatenation();
  }

  Future<void> _write(
    DatabaseExecutor db,
    String owner,
    String kind,
    String key,
    List<int> bytes, {
    int? totalSize,
  }) async {
    await db.insert('cache', {
      'owner': owner,
      'kind': kind,
      'key': key,
      'data': bytes is Uint8List ? bytes : Uint8List.fromList(bytes),
      'used': DateTime.now().millisecondsSinceEpoch,
      'size': totalSize ?? bytes.length,
    }, conflictAlgorithm: ConflictAlgorithm.replace);
  }

  Future<void> clear(String owner) async {
    await (await _open()).delete('cache', where: 'owner=?', whereArgs: [owner]);
  }

  Future<JsonObject?> conversations(String owner) async =>
      _get(await _open(), owner, 'list');
  Future<JsonObject?> history(String owner, String id) async =>
      _get(await _open(), owner, 'history', id);
  Future<JsonObject?> checkpoint(String owner) async =>
      _get(await _open(), owner, 'sync');

  Future<void> saveConversations(
    String owner,
    JsonObject page,
    bool Function() current,
  ) async {
    await (await _open()).transaction((tx) async {
      if (!current()) return;
      await _saveList(tx, owner, resultItems(page));
    });
  }

  Future<void> _saveList(
    DatabaseExecutor db,
    String owner,
    Iterable<JsonObject> rows,
  ) async {
    final cloud = rows
        .where((row) => row['encryption_mode'] == 'CLOUD')
        .toList();
    for (final row in cloud) {
      if (row['conversation_id'] case final String id
          when row['banned'] == true) {
        await _removeConversation(db, owner, id);
      }
    }
    await _put(db, owner, 'list', '', {
      'items': cloud.take(500).toList(),
      'next_page_token': null,
    });
  }

  Future<void> saveHistory(
    String owner,
    String id,
    JsonObject page,
    bool Function() current,
  ) async {
    await (await _open()).transaction((tx) async {
      if (!current()) return;
      if (resultItems(page).isEmpty &&
          await _get(tx, owner, 'history', id) == null)
        return;
      await _saveHistory(tx, owner, id, resultItems(page));
      await tx.rawDelete(
        '''
        DELETE FROM cache WHERE owner=? AND kind='history' AND key IN (
          SELECT key FROM cache WHERE owner=? AND kind='history' ORDER BY used DESC LIMIT -1 OFFSET 100)
      ''',
        [owner, owner],
      );
    });
  }

  Future<void> _saveHistory(
    DatabaseExecutor db,
    String owner,
    String id,
    List<JsonObject> rows,
  ) {
    final recent = <JsonObject>[];
    var bytes = 0;
    for (final row in rows.take(50)) {
      bytes += utf8.encode(jsonEncode(row)).length;
      if (bytes > 768 * 1024) break;
      recent.add(row);
    }
    return _put(db, owner, 'history', id, {
      'items': recent,
      'next_before_seq': null,
    });
  }

  Future<void> reset(String owner) async {
    await (await _open()).delete(
      'cache',
      where: "owner=? AND kind IN ('history','media','sync','list')",
      whereArgs: [owner],
    );
  }

  Future<void> invalidate(
    String owner,
    String id, {
    bool banned = false,
  }) async {
    await (await _open()).transaction((tx) async {
      await _removeConversation(tx, owner, id);
      final list = await _get(tx, owner, 'list');
      if (list != null) {
        await _saveList(tx, owner, [
          for (final row in resultItems(list))
            if (row['conversation_id'] != id)
              row
            else if (banned)
              {...row, 'banned': true, 'can_send': false},
        ]);
      }
    });
  }

  Future<void> _removeConversation(
    DatabaseExecutor db,
    String owner,
    String id,
  ) async {
    await db.delete(
      'cache',
      where: "owner=? AND kind='history' AND key=?",
      whereArgs: [owner, id],
    );
    await _removeMediaPrefix(db, owner, '$id|');
  }

  Future<void> _removeMediaPrefix(
    DatabaseExecutor db,
    String owner,
    String prefix,
  ) async {
    await db.rawDelete(
      "DELETE FROM cache WHERE owner=? AND kind='media' AND substr(key, 1, length(?))=?",
      [owner, prefix, prefix],
    );
  }

  Future<void> removeMessage(
    String owner,
    String id,
    String message,
    bool recall,
  ) async {
    await (await _open()).transaction(
      (tx) => _removeMessage(tx, owner, id, message, recall),
    );
  }

  Future<void> _removeMessage(
    DatabaseExecutor tx,
    String owner,
    String id,
    String message,
    bool recall,
  ) async {
    await _removeMediaPrefix(tx, owner, '$id|$message|');
    final page = await _get(tx, owner, 'history', id);
    if (page == null) return;
    final rows = <JsonObject>[];
    for (final row in resultItems(page)) {
      if (row['message_id'] != message) {
        rows.add(row);
      } else if (recall) {
        rows.add(
          {...row, 'content_state': 'RECALLED'}
            ..remove('cloud_content')
            ..remove('attachment_ids'),
        );
      }
    }
    await _put(tx, owner, 'history', id, {...page, 'items': rows});
  }

  Future<void> sync(
    String owner,
    String cursor,
    List<JsonObject> events,
    Set<String> deliveries, {
    List<JsonObject>? snapshot,
    required bool Function() current,
  }) async {
    await (await _open()).transaction((tx) async {
      if (!current()) return;
      if (snapshot != null) {
        await tx.delete(
          'cache',
          where: "owner=? AND kind IN ('history','media')",
          whereArgs: [owner],
        );
      }
      final list = await _get(tx, owner, 'list');
      final previous = list == null ? <JsonObject>[] : resultItems(list);
      final summaries = <Object?, JsonObject>{
        for (final row in previous) row['conversation_id']: row,
      };
      var changed = snapshot != null;
      if (snapshot != null) {
        summaries.clear();
        for (final row in snapshot) {
          final id = row['conversation_id'];
          final old = previous
              .where((entry) => entry['conversation_id'] == id)
              .firstOrNull;
          summaries[id] = {...?old, ...row};
        }
      }
      for (final item in events) {
        final event = item['event'];
        final data = item['data'] as JsonObject;
        if (data['user_id'] case final String user
            when event == 'block.updated') {
          await _removeMedia(tx, owner, 'profile|$user');
        }
        final id = data['conversation_id'];
        if (id is! String) continue;
        if (event == 'conversation.updated') {
          changed = true;
          if (data['visible'] == false) {
            summaries.remove(id);
            await _removeConversation(tx, owner, id);
          } else if (data['conversation'] case final JsonObject row) {
            summaries[id] = {...?summaries[id], ...row};
          }
        } else if (const {
          'message.receive',
          'message.edited',
          'message.recall',
          'message.view_deleted',
        }.contains(event)) {
          if (event == 'message.recall' || event == 'message.view_deleted') {
            final message = data['message_id'];
            if (message is String)
              await _removeMessage(
                tx,
                owner,
                id,
                message,
                event == 'message.recall',
              );
            continue;
          }
          final page = await _get(tx, owner, 'history', id);
          if (page == null) continue;
          final rows = resultItems(page)
              .where((row) => row['message_id'] != data['message_id'])
              .toList();
          if (data['encryption_mode'] == 'CLOUD' &&
              (event == 'message.receive' || event == 'message.edited')) {
            rows.add(data);
          }
          rows.sort(
            (a, b) =>
                BigInt.parse(b['seq'] as String)
                    .compareTo(BigInt.parse(a['seq'] as String)),
          );
          await _saveHistory(tx, owner, id, rows);
        }
      }
      if (changed) await _saveList(tx, owner, summaries.values);
      await _put(tx, owner, 'sync', '', {
        'cursor': cursor,
        'items': [],
        'deliveries': deliveries.toList(),
      });
    });
  }

  static const _mediaLifetime = Duration(days: 7);
  static const _mediaBudget = 128 * 1024 * 1024;
  static const _mediaLimit = 4 * 1024 * 1024 + 16;

  Future<Uint8List?> media(String owner, String id) async {
    final db = await _open();
    final now = DateTime.now().millisecondsSinceEpoch;
    return db.transaction((tx) async {
      final rows = await tx.query(
        'cache',
        columns: ['size'],
        where: "owner=? AND kind='media' AND key=? AND used>=?",
        whereArgs: [owner, id, now - _mediaLifetime.inMilliseconds],
      );
      if (rows.isEmpty) return null;
      final parts = await tx.query(
        'media_parts',
        columns: ['data'],
        where: 'owner=? AND key=?',
        whereArgs: [owner, id],
        orderBy: 'part',
      );
      final buffer = BytesBuilder(copy: false);
      for (final part in parts) {
        buffer.add(part['data'] as Uint8List);
      }
      if (buffer.length != rows.single['size']) return null;
      await tx.update(
        'cache',
        {'used': now},
        where: "owner=? AND kind='media' AND key=?",
        whereArgs: [owner, id],
      );
      return buffer.takeBytes();
    });
  }

  Future<JsonObject?> profile(String owner, String key) async {
    final id = 'profile|$key';
    final bytes = await media(owner, id);
    return bytes == null ? null : _openValue(owner, 'media', id, bytes);
  }

  Future<void> saveProfile(
    String owner,
    String key,
    JsonObject value,
    bool Function() current,
  ) async {
    final id = 'profile|$key';
    final bytes = await _sealValue(owner, 'media', id, value);
    await saveMedia(owner, id, bytes, current);
  }

  Future<void> removeProfile(String owner, String key) =>
      removeMedia(owner, 'profile|$key');

  Future<void> removeMedia(String owner, String key) async =>
      _removeMedia(await _open(), owner, key);

  Future<void> _removeMedia(
    DatabaseExecutor db,
    String owner,
    String key,
  ) async {
    await db.delete(
      'cache',
      where: "owner=? AND kind='media' AND key=?",
      whereArgs: [owner, key],
    );
  }

  Future<void> saveMedia(
    String owner,
    String id,
    Uint8List bytes,
    bool Function() current,
  ) async {
    if (bytes.length > _mediaLimit) return;
    await (await _open()).transaction((tx) async {
      if (!current()) return;
      await _write(tx, owner, 'media', id, const [], totalSize: bytes.length);
      const partSize = 512 * 1024;
      final writes = tx.batch();
      for (var offset = 0; offset < bytes.length; offset += partSize) {
        writes.insert('media_parts', {
          'owner': owner,
          'key': id,
          'part': offset ~/ partSize,
          'data': Uint8List.sublistView(
            bytes,
            offset,
            (offset + partSize).clamp(0, bytes.length),
          ),
        });
      }
      await writes.commit(noResult: true);
      await tx.delete(
        'cache',
        where: "kind='media' AND used<?",
        whereArgs: [
          DateTime.now().millisecondsSinceEpoch - _mediaLifetime.inMilliseconds,
        ],
      );
      final rows = await tx.query(
        'cache',
        columns: ['rowid', 'size'],
        where: "kind='media'",
        orderBy: 'used DESC, rowid DESC',
      );
      var total = 0;
      final batch = tx.batch();
      for (final row in rows) {
        total += row['size'] as int;
        if (total > _mediaBudget)
          batch.delete('cache', where: 'rowid=?', whereArgs: [row['rowid']]);
      }
      await batch.commit(noResult: true);
    });
  }

  Future<void> clearMedia(String owner) async {
    final db = await _open();
    await _clearMedia(db, owner);
    await db.execute('VACUUM');
  }

  Future<void> _clearMedia(DatabaseExecutor db, String owner) async {
    await db.delete(
      'cache',
      where: "owner=? AND kind='media'",
      whereArgs: [owner],
    );
  }
}
