part of '../black_hole_mls.dart';

class MlsClient {
  MlsClient._(
    this.instanceId,
    this.userId,
    this.deviceId,
    this._public,
    this._identity,
    this._signer,
    this._db,
    this._store,
    this._request,
  );
  final String instanceId, userId, deviceId;
  final Uint8List _public, _signer;
  final SimpleKeyPair _identity;
  final MlsEngine _db;
  final _Store _store;
  final MlsRequest _request;
  Future<void> _tail = Future.value();
  bool _closed = false;
  static Future<MlsClient> open({
    required String instanceId,
    required String userId,
    required String deviceId,
    required Uint8List signingSeed,
    required Uint8List signingPublicKey,
    required Uint8List storageKey,
    required String directory,
    required MlsRequest request,
    String? libraryPath,
  }) async {
    if ([signingSeed, signingPublicKey, storageKey].any((k) => k.length != 32))
      throw const MlsException('MLS_INVALID');
    final identity = await Ed25519().newKeyPairFromSeed(signingSeed);
    if (base64Encode((await identity.extractPublicKey()).bytes) !=
        base64Encode(signingPublicKey))
      throw const MlsException('MLS_INVALID');
    await Openmls.init(libraryPath: libraryPath);
    final store = await _Store.open(
      directory,
      storageKey,
      _bytes([instanceId, userId, deviceId]),
    );
    try {
      final engine = await MlsEngine.create(
        dbPath: '${store.dir.path}/groups.db',
        encryptionKey: storageKey,
      );
      final signer = serializeSigner(
        ciphersuite: _suite,
        privateKey: signingSeed,
        publicKey: signingPublicKey,
      );
      return MlsClient._(
        instanceId,
        userId,
        deviceId,
        Uint8List.fromList(signingPublicKey),
        identity,
        signer,
        engine,
        store,
        request,
      );
    } catch (_) {
      await store.lock.close();
      rethrow;
    }
  }

  Future<T> _serial<T>(Future<T> Function() work) {
    if (_closed) throw const MlsException('MLS_STORAGE');
    final result = _tail.then((_) => work());
    _tail = result.then<void>((_) {}, onError: (Object _, StackTrace __) {});
    return result;
  }

  Future<void> close() async {
    _closed = true;
    await _tail;
    try {
      await _db.close();
    } finally {
      _signer.fillRange(0, _signer.length, 0);
      await _store.lock.close();
    }
  }

  String _base(String room) {
    if (!RegExp(r'^[A-Za-z0-9_-]{1,128}$').hasMatch(room))
      throw const MlsException('MLS_INVALID');
    return '/v1/conversations/$room/mls';
  }

  Future<Json> _state(String room) =>
      _request('GET', '${_base(room)}/state', null);
  Future<Json> _pins(String room) async =>
      (await _store.read('trust:$room') as Json?) ?? {};
  List<MlsPeer> _peers(List roster) => roster.cast<Json>().map((row) {
    final identity = base64Decode(row['public_identity']);
    if (identity.length != 37 ||
        ascii.decode(identity.sublist(0, 5), allowInvalid: true) != 'BHDP1' ||
        _hash(identity) != row['fingerprint'])
      throw const MlsException('MLS_INVALID');
    return MlsPeer(row['user_id'], row['device_id'], row['fingerprint']);
  }).toList();
  bool _known(Json pins, MlsPeer peer) => peer.deviceId == deviceId
      ? peer.userId == userId &&
            peer.fingerprint == _hash([...ascii.encode('BHDP1'), ..._public])
      : pins[peer.deviceId] == '${peer.userId}/${peer.fingerprint}';
  Future<List<MlsPeer>> unverified(String conversationId) => _serial(() async {
    final state = await _state(conversationId);
    final pins = await _pins(conversationId);
    final missing = _peers(state['roster'])
        .where((p) => !_known(pins, p))
        .toList();
    final historic = await _store.read('review:$conversationId') as List? ?? [];
    for (final p in historic.map((v) => MlsPeer.fromJson(v))) {
      if (!_known(pins, p) &&
          !missing.any(
            (v) => v.deviceId == p.deviceId && v.fingerprint == p.fingerprint,
          ))
        missing.add(p);
    }
    return missing;
  });
  Future<void> trust(String conversationId, List<MlsPeer> reviewed) =>
      _serial(() async {
        final pins = await _pins(conversationId);
        for (final peer in reviewed) {
          if (!RegExp(r'^[a-f0-9]{64}$').hasMatch(peer.fingerprint) ||
              peer.deviceId == deviceId)
            throw const MlsException('MLS_INVALID');
          pins[peer.deviceId] = '${peer.userId}/${peer.fingerprint}';
        }
        await _store.write('trust:$conversationId', pins);
      });
  Future<void> _checkPins(String room, List roster) async {
    final pins = await _pins(room);
    final missing = _peers(roster).where((p) => !_known(pins, p)).toList();
    if (missing.isNotEmpty) {
      await _store.write(
        'review:$room',
        missing.map((p) => p.toJson()).toList(),
      );
      throw const MlsException('MLS_TRUST_REQUIRED');
    }
  }

  Uint8List get _credential =>
      _bytes(['blackhole-mls-device-v1', instanceId, userId, deviceId]);
  Future<void> replenish() => _serial(_replenish);
  Future<void> _replenish() async {
    final available = await _request('GET', '/v1/keys/packages', null);
    if ((available['remaining'] as int) >= 8) return;
    final pending = await _store.read('upload') as Json?;
    if (pending != null) {
      if (DateTime.parse(pending['packages'][0]['expires_at'])
          .isAfter(DateTime.now())) {
        await _request('POST', '/v1/keys/packages', pending);
        await _store.remove('upload');
        return;
      }
      await _store.remove('upload');
    }
    final entries = <Json>[];
    const kind = 'MLS_KEY_PACKAGE';
    for (var i = 0; i < 16; i++) {
      final pkg = await _db.createKeyPackageWithOptions(
        ciphersuite: _suite,
        signerBytes: _signer,
        credentialIdentity: _credential,
        signerPublicKey: _public,
        options: KeyPackageOptions(
          lastResort: false,
          capabilities: _capabilities,
          lifetimeSeconds: BigInt.from(8 * 86400),
        ),
      );
      final bytes = pkg.keyPackageBytes;
      final id = _hash(bytes);
      final expiry = DateTime.fromMillisecondsSinceEpoch(
        DateTime.now().millisecondsSinceEpoch + 7 * 86400000,
        isUtc: true,
      ).toIso8601String();
      final signed = _bytes([
        'blackhole-key-package-v1',
        instanceId,
        userId,
        deviceId,
        1,
        kind,
        id,
        expiry,
      ]);
      final signature = await Ed25519().sign(signed, keyPair: _identity);
      entries.add({
        'package_id': id,
        'kind': kind,
        'expires_at': expiry,
        'public_payload': base64Encode(bytes),
        'device_signature': base64Encode(signature.bytes),
      });
    }
    final payload = {'protocol_version': 1, 'packages': entries};
    await _store.write('upload', payload);
    await _request('POST', '/v1/keys/packages', payload);
    await _store.remove('upload');
  }

  Future<void> prepare(String conversationId) =>
      _serial(() => _prepare(conversationId));

  Future<Json> sendText(
    String conversationId,
    String message,
    String clientId, {
    List<String> attachmentIds = const [],
  }) => _serial(() async {
    final attachments = [...attachmentIds]..sort();
    try {
      return await _sendOnce(conversationId, message, clientId, attachments);
    } on MlsException catch (e) {
      if (e.code != 'MLS_STATE_CHANGED') rethrow;
      // The relay checks idempotency before rejecting a stale epoch. This
      // exact ciphertext was never accepted; seal the retry in the new epoch.
      await _store.remove('draft:$conversationId:$clientId');
      return _sendOnce(conversationId, message, clientId, attachments);
    }
  });

  Future<Json> _sendOnce(
    String conversationId,
    String message,
    String clientId,
    List<String> attachmentIds,
  ) async {
    final room = conversationId;
    final name = 'draft:$room:$clientId';
    final hash = _hash(_bytes([message, attachmentIds]));
    final cached = await _store.read('sent:$room:$clientId') as Json?;
    if (cached != null) {
      if (cached['hash'] != hash) throw const MlsException('MLS_INVALID');
      return cached['ack'] as Json;
    }
    var draft = await _store.read(name) as Json?;
    if (draft != null && draft['hash'] != hash)
      throw const MlsException('MLS_INVALID');
    if (draft == null) {
      await _prepare(room);
      final gid = _gid(room);
      final epoch = (await _db.groupEpoch(groupIdBytes: gid)).toInt();
      final context = [
        'blackhole-mls-text-v1',
        instanceId,
        room,
        epoch,
        clientId,
        userId,
        deviceId,
        attachmentIds,
      ];
      final box = await _db.createMessage(
        groupIdBytes: gid,
        signerBytes: _signer,
        aad: _bytes(context),
        message: _bytes([context, message]),
      );
      draft = {
        'hash': hash,
        'body': {
          'request_id': clientId,
          'epoch': epoch,
          'attachment_ids': attachmentIds,
          'ciphertext': base64Encode(box.ciphertext),
        },
      };
      await _store.write(name, draft);
    }
    final ack = await _request(
      'POST',
      '${_base(room)}/messages',
      draft['body'] as Json,
    );
    await _store.write('text:$room:$deviceId:$clientId', {
      'text': message,
      'device': deviceId,
      'user': userId,
      'attachments': attachmentIds,
      'position': ack['position'],
    });
    await _store.write('sent:$room:$clientId', {'hash': hash, 'ack': ack});
    await _store.remove(name);
    return ack;
  }

  Future<String> readText(String conversationId, Json message) => _serial(
    () async {
      final id = message['request_id'] ?? message['client_message_id'];
      final author = message['sender_device_id'];
      if (id is! String ||
          author is! String ||
          message['sender_user_id'] is! String ||
          (message['conversation_id'] != null &&
              message['conversation_id'] != conversationId))
        throw const MlsException('MLS_INVALID');
      Future<Json?> cached() async =>
          await _store.read('text:$conversationId:$author:$id') as Json?;
      final position = message['mls_position'] ?? message['position'];
      Future<bool> rejected() async =>
          await _store.read('rejected:$conversationId:$position') != null;
      if (await rejected()) throw const MlsException('MLS_INVALID');
      var row = await cached();
      if (row == null) {
        await _prepare(conversationId);
        if (await rejected()) throw const MlsException('MLS_INVALID');
        row = await cached();
      }
      if (row == null) throw const MlsException('MLS_PENDING');
      if (message['sender_user_id'] != row['user'] ||
          (message['mls_position'] ?? message['position']) != row['position'] ||
          jsonEncode(message['attachment_ids'] ?? []) !=
              jsonEncode(row['attachments']))
        throw const MlsException('MLS_INVALID');
      return row['text'] as String;
    },
  );
}
