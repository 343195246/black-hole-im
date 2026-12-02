part of 'im_api.dart';

extension SecureConversations on ImApi {
  Future<MlsClient> _openMls(Session session) async {
    if (!supportsMls ||
        !signedDevices ||
        localState == null ||
        instanceId == null) {
      throw const ImApiError('MLS_UNAVAILABLE');
    }
    final user = stringField(await userProfile(session), 'user_id');
    final identity = await _identity(session.deviceId);
    final directory = await localState!();
    final deviceScope = sha256.convert(
      utf8.encode(jsonEncode([instanceId, user, session.deviceId])),
    );
    final keyName = _secureKey('mls-storage', deviceScope.toString());
    var stored = await deviceStorage.read(key: keyName);
    if (stored == null) {
      final rng = Random.secure();
      stored = base64Encode(List.generate(32, (_) => rng.nextInt(256)));
      await deviceStorage.write(key: keyName, value: stored);
    }
    return MlsClient.open(
      instanceId: instanceId!,
      userId: user,
      deviceId: session.deviceId,
      signingSeed: Uint8List.fromList(
        await identity.pair.extractPrivateKeyBytes(),
      ),
      signingPublicKey: Uint8List.fromList(identity.identity.sublist(5)),
      storageKey: base64Decode(stored),
      directory: '${directory.path}/mls-$deviceScope',
      request: (method, path, body) async {
        final relative = Uri.parse(path);
        if (relative.hasAuthority ||
            relative.hasScheme ||
            !relative.path.startsWith('/v1/')) {
          throw const ImApiError('MLS_INVALID');
        }
        try {
          return await _request(
            method,
            relative.path,
            query: relative.hasQuery ? relative.queryParameters : null,
            body: body,
            session: session,
          );
        } on ImApiError catch (error) {
          throw MlsException(error.code);
        }
      },
    );
  }

  Future<T> _withMls<T>(
    Session session,
    Future<T> Function(MlsClient) operation,
  ) async {
    final opening = _mls.putIfAbsent(
      session.accessToken,
      () => _openMls(session),
    );
    try {
      late final MlsClient client;
      try {
        client = await opening;
      } catch (_) {
        if (identical(opening, _mls[session.accessToken]))
          _mls.remove(session.accessToken);
        rethrow;
      }
      return await operation(client);
    } on MlsException catch (e) {
      throw ImApiError(e.code);
    } on ImApiError {
      rethrow;
    } catch (_) {
      throw const ImApiError('MLS_UNAVAILABLE');
    }
  }

  Future<void> replenishPackages(Session session) =>
      _withMls(session, (m) => m.replenish());
  Future<List<MlsPeer>> unverifiedPeers(Session session, String room) =>
      _withMls(session, (m) => m.unverified(room));
  Future<void> trustPeers(
    Session session,
    String room,
    List<MlsPeer> reviewed,
  ) => _withMls(session, (m) => m.trust(room, reviewed));
  Future<void> prepareMls(Session session, String room) =>
      _withMls(session, (m) => m.prepare(room));

  Future<JsonObject> _sendMls(Session session, JsonObject draft) => _withMls(
    session,
    (m) => m.sendText(
      stringField(draft, 'conversation_id'),
      stringField(draft, 'local_text'),
      stringField(draft, 'client_message_id'),
      attachmentIds: (draft['attachment_ids'] as List? ?? []).cast<String>(),
    ),
  );

  Future<String> decryptText(
    Session session,
    String room,
    JsonObject message,
  ) => _withMls(session, (m) => m.readText(room, message));

  Future<void> _closeMls(String token) async {
    final client = _mls.remove(token);
    if (client != null) {
      try {
        await (await client).close();
      } catch (_) {
        /* session exit */
      }
    }
  }
}
