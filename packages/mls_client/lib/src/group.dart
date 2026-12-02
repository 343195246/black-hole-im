part of '../black_hole_mls.dart';

extension _Groups on MlsClient {
  Uint8List _gid(String room) => utf8.encode('$instanceId/$room');
  MlsGroupConfig get _cfg => MlsGroupConfig.defaultConfig(ciphersuite: _suite);
  Future<bool> _exists(Uint8List id) async => (await _db.groupIds()).any(
    (stored) => base64Encode(stored) == base64Encode(id),
  );
  List<Json> _rows(Json j, String field) => (j[field] as List).cast<Json>();
  String _checkLeaf(MlsMemberInfo leaf, List<Json> roster) {
    final credential = MlsCredential.deserialize(bytes: leaf.credential);
    final vector = jsonDecode(utf8.decode(credential.identity()));
    if (vector is! List ||
        vector.length != 4 ||
        vector[0] != 'blackhole-mls-device-v1' ||
        vector[1] != instanceId)
      throw const MlsException('MLS_INVALID');
    final identity = base64Encode([
      ...ascii.encode('BHDP1'),
      ...leaf.signatureKey,
    ]);
    if (!roster.any(
      (r) =>
          r['device_id'] == vector[3] &&
          r['user_id'] == vector[2] &&
          r['public_identity'] == identity,
    ))
      throw const MlsException('MLS_INVALID');
    return vector[3] as String;
  }

  Future<void> _exactTree(String room, List<Json> roster) async {
    final members = await _db.groupMembers(groupIdBytes: _gid(room));
    final ids = members.map((leaf) => _checkLeaf(leaf, roster)).toSet();
    if (ids.length != members.length || ids.length != roster.length)
      throw const MlsException('MLS_INVALID');
  }

  List<int> _epochBinding(
    String room,
    Json event,
    List<Json> roster,
    String kind,
    bool membersCanSend,
  ) {
    final leaves = [...roster]
      ..sort((a, b) => (a['device_id'] as String).compareTo(b['device_id']));
    return _bytes([
      'blackhole-mls-commit-v1',
      instanceId,
      room,
      event['request_id'],
      event['previous_epoch'],
      event['roster_version'],
      leaves
          .map(
            (r) => [r['user_id'], r['device_id'], r['fingerprint'], r['role']],
          )
          .toList(),
      membersCanSend,
      kind,
      _hash(base64Decode(event['commit'])),
    ]);
  }

  Future<void> _verifySig(
    List<int> content,
    String sig,
    String identity,
  ) async {
    final key = SimplePublicKey(
      base64Decode(identity).sublist(5),
      type: KeyPairType.ed25519,
    );
    if (!await Ed25519().verify(
      content,
      signature: Signature(base64Decode(sig), publicKey: key),
    ))
      throw const MlsException('MLS_INVALID');
  }

  bool _manager(String kind, Json member) =>
      kind == 'DIRECT' || ['OWNER', 'ADMIN'].contains(member['role']);

  Future<void> _prepare(String room) async {
    await _replenish();
    for (var attempt = 0; attempt < 5; attempt++) {
      final state = await _state(room);
      final target = _rows(state, 'roster');
      await _checkPins(room, target);
      var snapshot = await _store.read('snapshot:$room') as Json?;
      var pos = snapshot?['position'] as String? ?? '0';
      // Sync even when epochs agree. Messages are intermixed with membership transitions.
      while (BigInt.parse(pos) < BigInt.parse(state['last_position'])) {
        final updates = await _request(
          'GET',
          '${_base(room)}/updates?after=$pos&limit=50',
          null,
        );
        final items = _rows(updates, 'items');
        for (final event in items) {
          if (BigInt.parse(event['position']) <= BigInt.parse(pos))
            throw const MlsException('MLS_INVALID');
          if (event['kind'] == 'COMMIT') {
            snapshot = await _applyCommit(room, state['kind'], event, snapshot);
          } else if (event['kind'] == 'MESSAGE' && snapshot != null) {
            await _applyMessage(room, state['kind'], snapshot, event);
          } else {
            throw const MlsException('MLS_INVALID');
          }
          pos = event['position'];
          snapshot['position'] = pos;
          await _store.write('snapshot:$room', snapshot);
        }
        if (updates['has_more'] != true) break;
        if (items.isEmpty) throw const MlsException('MLS_INVALID');
      }
      final pending = await _store.read('commit:$room') as Json?;
      if (pending != null &&
          (snapshot?['epoch'] ?? -1) > pending['previous_epoch'])
        await _store.remove('commit:$room');
      final haveIds = (state['committed_devices'] as List)
          .cast<String>()
          .toSet();
      if (snapshot != null &&
          snapshot['epoch'] == state['epoch'] &&
          state['roster_version'] == state['committed_version'] &&
          haveIds.length == target.length &&
          target.every((row) => haveIds.contains(row['device_id']))) {
        await _exactTree(room, target);
        return;
      }
      final me = target.singleWhere((r) => r['device_id'] == deviceId);
      if (!_manager(state['kind'], me) ||
          (snapshot != null &&
              !_rows(snapshot, 'roster').any(
                (peer) =>
                    peer['device_id'] == deviceId &&
                    _manager(state['kind'], peer),
              )) ||
          (snapshot == null &&
              (state['epoch'] != -1 ||
                  state['bootstrap_device_id'] != deviceId))) {
        throw const MlsException('MLS_PENDING');
      }
      if (snapshot != null && snapshot['epoch'] != state['epoch']) continue;
      var submit = await _store.read('commit:$room') as Json?;
      if (submit != null &&
          (submit['roster_version'] != state['roster_version'] ||
              submit['previous_epoch'] != state['epoch'])) {
        // A policy change could race an ACK. An updated state query above must still show the previous epoch.
        await _store.remove('commit:$room');
        submit = null;
      }
      submit ??= await _makeCommit(room, state, target, haveIds);
      await _store.write('commit:$room', submit);
      await _request('POST', '${_base(room)}/commits', submit);
    }
    throw const MlsException('MLS_PENDING');
  }

  Future<Json> _makeCommit(
    String room,
    Json state,
    List<Json> target,
    Set<String> haveIds,
  ) async {
    final gid = _gid(room);
    final bootstrap = state['epoch'] == -1;
    Uint8List commit = Uint8List(0);
    Uint8List? welcome;
    final add = bootstrap
        ? <String>[]
        : target
              .where((r) => !haveIds.contains(r['device_id']))
              .map((r) => r['device_id'] as String)
              .toList();
    final next = bootstrap
        ? target.where((r) => r['device_id'] == deviceId).toList()
        : target;
    if (bootstrap) {
      // A crash before writing the bootstrap journal can leave the locally created epoch zero.
      if (!await _exists(gid)) {
        await _db.createGroupWithBuilder(
          config: _cfg,
          signerBytes: _signer,
          credentialIdentity: _credential,
          signerPublicKey: _public,
          groupId: gid,
          capabilities: _capabilities,
        );
      }
      await _exactTree(room, next);
    } else {
      final packages = <Uint8List>[];
      if (add.isNotEmpty) {
        final claimed = await _request('POST', '/v1/keys/bundles/claim', {
          'package_kind': 'MLS_KEY_PACKAGE',
          'conversation_id': room,
          'claim_id': _uuid(),
          'target_device_ids': add,
        });
        final seen = <String>{};
        for (final b in _rows(claimed, 'bundles')) {
          final peer = target.singleWhere(
            (r) => r['device_id'] == b['device_id'],
          );
          if (!add.contains(b['device_id']) ||
              !seen.add(b['device_id']) ||
              b['public_identity'] != peer['public_identity'] ||
              b['user_id'] != peer['user_id'])
            throw const MlsException('MLS_INVALID');
          final pkg = _rows(b, 'packages').single;
          final payload = base64Decode(pkg['public_payload']);
          if (pkg['kind'] != 'MLS_KEY_PACKAGE' ||
              pkg['package_id'] != _hash(payload) ||
              !DateTime.parse(pkg['expires_at']).isAfter(DateTime.now()))
            throw const MlsException('MLS_INVALID');
          await _verifySig(
            _bytes([
              'blackhole-key-package-v1',
              instanceId,
              b['user_id'],
              b['device_id'],
              1,
              pkg['kind'],
              pkg['package_id'],
              pkg['expires_at'],
            ]),
            pkg['device_signature'],
            peer['public_identity'],
          );
          packages.add(payload);
        }
        if (seen.length != add.length) throw const MlsException('MLS_INVALID');
      }
      final prev = await _store.read('snapshot:$room') as Json;
      final old = _rows(prev, 'roster');
      final remove = <int>[];
      for (final leaf in await _db.groupMembers(groupIdBytes: gid)) {
        final id = _checkLeaf(leaf, old);
        if (!target.any((r) => r['device_id'] == id)) remove.add(leaf.index);
      }
      // No outgoing commit exists in the journal. Clear a native pending commit left before persistence.
      await _db.clearPendingCommit(groupIdBytes: gid);
      final result = await _db.flexibleCommit(
        groupIdBytes: gid,
        signerBytes: _signer,
        options: FlexibleCommitOptions(
          addKeyPackages: packages,
          removeIndices: Uint32List.fromList(remove),
          forceSelfUpdate: true,
          consumePendingProposals: false,
          createGroupInfo: true,
          useRatchetTreeExtension: true,
          keepPending: true,
        ),
      );
      commit = result.commit;
      welcome = result.welcome;
    }
    final req = <String, dynamic>{
      'request_id': _uuid(),
      'previous_epoch': state['epoch'],
      'roster_version': state['roster_version'],
      'device_ids': next.map((r) => r['device_id']).toList(),
      'commit': base64Encode(commit),
      'welcome': welcome == null ? null : base64Encode(welcome),
      'welcome_device_ids': add,
    };
    req['signature'] = base64Encode(
      (await Ed25519().sign(
        _epochBinding(
          room,
          req,
          next,
          state['kind'],
          state['members_can_send'],
        ),
        keyPair: _identity,
      )).bytes,
    );
    return req;
  }

  Future<Json> _applyCommit(
    String room,
    String kind,
    Json event,
    Json? prev,
  ) async {
    final gids = _gid(room);
    final ids = (event['device_ids'] as List).cast<String>().toSet();
    final next = _rows(
      event,
      'roster',
    ).where((r) => ids.contains(r['device_id'])).toList();
    if (next.length != ids.length || !ids.contains(deviceId))
      throw const MlsException('MLS_INVALID');
    await _checkPins(room, next);
    final epoch = event['epoch'] as int;
    final author = event['sender_device_id'];
    final sender = next.singleWhere((r) => r['device_id'] == author);
    if (!_manager(kind, sender) || sender['user_id'] != event['sender_user_id'])
      throw const MlsException('MLS_INVALID');
    // A removed device cannot observe intermediate epochs. Its new, specifically
    // addressed Welcome establishes a fresh tree after independent signer checks.
    final rejoining =
        prev != null &&
        event['welcome'] != null &&
        epoch > (prev['epoch'] as int) + 1;
    if (prev != null &&
        !rejoining &&
        (!_rows(
              prev,
              'roster',
            ).any((r) => r['device_id'] == author && _manager(kind, r)) ||
            prev['epoch'] != epoch - 1))
      throw const MlsException('MLS_INVALID');
    await _verifySig(
      _epochBinding(
        room,
        {...event, 'previous_epoch': epoch - 1},
        next,
        kind,
        event['members_can_send'],
      ),
      event['signature'],
      sender['public_identity'],
    );
    final exists = await _exists(gids);
    final nativeEpoch = exists
        ? (await _db.groupEpoch(groupIdBytes: gids)).toInt()
        : -1;
    if (nativeEpoch != epoch) {
      if (event['welcome'] != null && (prev == null || !exists || rejoining)) {
        final welcome = base64Decode(event['welcome']);
        final details = await _db.inspectWelcome(
          config: _cfg,
          welcomeBytes: welcome,
        );
        if (base64Encode(details.groupId) != base64Encode(gids) ||
            details.epoch.toInt() != epoch ||
            details.ciphersuite != _suite)
          throw const MlsException('MLS_INVALID');
        final info = await _db.welcomeGroupInfoExtensions(
          config: _cfg,
          welcomeBytes: welcome,
        );
        if (_checkLeaf(info.signer, next) != author)
          throw const MlsException('MLS_INVALID');
        if (rejoining && exists) await _db.deleteGroup(groupIdBytes: gids);
        await _db.joinGroupFromWelcome(
          config: _cfg,
          welcomeBytes: welcome,
          signerBytes: _signer,
        );
      } else if (author == deviceId && exists && nativeEpoch == epoch - 1) {
        final pending = await _store.read('commit:$room') as Json?;
        if (pending?['request_id'] != event['request_id'] ||
            pending?['commit'] != event['commit'])
          throw const MlsException('MLS_INVALID');
        await _db.mergePendingCommit(groupIdBytes: gids);
      } else if (prev != null && exists && nativeEpoch == epoch - 1) {
        final payload = base64Decode(event['commit']);
        final inspect = await _db.inspectMessage(
          groupIdBytes: gids,
          messageBytes: payload,
        );
        if (inspect.messageType != ProcessedMessageType.stagedCommit ||
            inspect.senderIndex == null)
          throw const MlsException('MLS_INVALID');
        final leaf = await _db.groupMemberAt(
          groupIdBytes: gids,
          leafIndex: inspect.senderIndex!,
        );
        if (leaf == null || _checkLeaf(leaf, _rows(prev, 'roster')) != author)
          throw const MlsException('MLS_INVALID');
        await _db.processMessage(groupIdBytes: gids, messageBytes: payload);
      } else {
        throw const MlsException('MLS_PENDING');
      }
    }
    await _exactTree(room, next);
    return {
      'epoch': epoch,
      'roster': next,
      'members_can_send': event['members_can_send'],
    };
  }

  Future<void> _applyMessage(
    String room,
    String kind,
    Json snapshot,
    Json event,
  ) async {
    final id = event['request_id'] as String;
    final author = event['sender_device_id'] as String;
    final epoch = event['epoch'] as int;
    if (snapshot['epoch'] != epoch) throw const MlsException('MLS_INVALID');
    final roster = _rows(snapshot, 'roster');
    final sender = roster.singleWhere((r) => r['device_id'] == author);
    if (sender['user_id'] != event['sender_user_id'] ||
        !_manager(kind, sender) &&
            (kind == 'CHANNEL' || snapshot['members_can_send'] != true))
      throw const MlsException('MLS_INVALID');
    if (author == deviceId) return;
    final payload = base64Decode(event['ciphertext']);
    final gid = _gid(room);
    final name = 'text:$room:$author:$id';
    final cached = await _store.read(name) as Json?;
    if (cached != null) {
      if (cached['cipherHash'] != _hash(payload) ||
          cached['position'] != event['position']) {
        throw const MlsException('MLS_INVALID');
      }
      // Complete a read interrupted between plaintext persistence and ratchet advancement.
      try {
        await _db.processMessage(groupIdBytes: gid, messageBytes: payload);
      } catch (_) {}
      return;
    }
    final inspect = await _db.inspectMessage(
      groupIdBytes: gid,
      messageBytes: payload,
    );
    if (inspect.messageType != ProcessedMessageType.application ||
        inspect.epoch.toInt() != epoch ||
        inspect.senderIndex == null)
      throw const MlsException('MLS_INVALID');
    final leaf = await _db.groupMemberAt(
      groupIdBytes: gid,
      leafIndex: inspect.senderIndex!,
    );
    if (leaf == null || _checkLeaf(leaf, roster) != author)
      throw const MlsException('MLS_INVALID');
    final clear = jsonDecode(utf8.decode(inspect.applicationMessage!));
    final expected = [
      'blackhole-mls-text-v1',
      instanceId,
      room,
      epoch,
      id,
      sender['user_id'],
      author,
      event['attachment_ids'] ?? [],
    ];
    if (clear is! List ||
        clear.length != 2 ||
        jsonEncode(clear.first) != jsonEncode(expected) ||
        clear.last is! String)
      throw const MlsException('MLS_INVALID');
    await _store.write(name, {
      'text': clear.last,
      'device': author,
      'user': sender['user_id'],
      'attachments': event['attachment_ids'] ?? [],
      'position': event['position'],
      'cipherHash': _hash(payload),
    });
    await _db.processMessage(groupIdBytes: gid, messageBytes: payload);
  }
}
