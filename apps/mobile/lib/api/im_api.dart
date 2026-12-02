import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:cryptography/cryptography.dart'
    show SecretBoxAuthenticationError;

import 'fixture_attachment.dart';
import 'fixture_video_source.dart';
import 'chat_cache.dart';
import 'device_identity.dart';

import 'package:black_hole_mls/black_hole_mls.dart'
    show MlsClient, MlsException, MlsPeer;
export 'package:black_hole_mls/black_hole_mls.dart' show MlsPeer;
part 'mls.dart';

typedef JsonObject = Map<String, dynamic>;
typedef AttachmentProgress = void Function(int loaded, int total);

String stringField(JsonObject value, String key) {
  final field = value[key];
  if (field is String && field.isNotEmpty) return field;
  throw const ImApiError('INVALID_RESPONSE');
}

List<JsonObject> resultItems(JsonObject result) {
  final items = result['items'];
  if (items is! List || items.any((item) => item is! JsonObject)) {
    throw const ImApiError('INVALID_RESPONSE');
  }
  return items.cast<JsonObject>();
}

enum DeviceStatus {
  pending,
  active,
  revoked;

  static DeviceStatus fromJson(Object? value) => switch (value) {
    'PENDING_VERIFICATION' => pending,
    'ACTIVE' => active,
    'REVOKED' => revoked,
    _ => throw const ImApiError('INVALID_RESPONSE'),
  };
}

class Session {
  const Session(
    this.accessToken,
    this.deviceId,
    this.status, {
    this.refreshToken,
  });

  factory Session.fromJson(JsonObject value) => Session(
    stringField(value, 'access_token'),
    stringField(value, 'device_id'),
    DeviceStatus.fromJson(value['device_status']),
    refreshToken: value['refresh_token'] as String?,
  );

  final String accessToken;
  final String deviceId;
  final DeviceStatus status;
  final String? refreshToken;

  Session withStatus(DeviceStatus status) =>
      Session(accessToken, deviceId, status, refreshToken: refreshToken);
}

class ImApiError implements Exception {
  const ImApiError(
    this.code, {
    this.status,
    this.retryAfter,
    this.challengedInstance,
  });
  final String? challengedInstance;

  final String code;
  final int? status;
  final int? retryAfter;

  String get message => switch (code) {
    'ACCOUNT_DISABLED' => '此账号已被管理员停用，请联系本节点管理员。',
    'ROOM_BANNED' => '此会话已被本节点管理员封禁，暂时无法进入。',
    'DEVICE_REVOKED' => '此设备已撤销，请重新登录。',
    'DEVICE_NOT_VERIFIED' => '设备尚未获授权。',
    'AUTH_REQUIRED' || 'INVALID_CREDENTIALS' => '请检查账号与密码，或重新登录。',
    'TOKEN_EXPIRED' => '登录已过期，请重新登录。',
    'VERIFICATION_INVALID' => '验证码有误或已过期，请重新获取。',
    'RATE_LIMITED' => '操作太频繁，请稍后重试。',
    'REGISTRATION_UNAVAILABLE' => '此手机号或用户名暂时无法注册。',
    'INVITE_REQUIRED' => '请输入有效的服务器邀请码，再获取短信验证码。',
    'CONTACT_REQUIRED' => '请先添加对方为联系人。',
    'REQUEST_INVALID' => '请求字段有误，请检查后重试。',
    'PAYLOAD_TOO_LARGE' => '图片或文件不能超过 100 MB。',
    'ATTACHMENT_NOT_READY' => '附件校验失败或已不可用。',
    'MEDIA_SHARE_FORBIDDEN' => '此媒体不允许分享到该会话。',
    'MEDIA_DOWNLOAD_FORBIDDEN' => '此会话已关闭媒体下载。',
    'RESOURCE_NOT_FOUND' => '附件或资源已不可用。',
    'STATE_CONFLICT' => '当前记录状态已变更，请刷新后重试。',
    'RECALL_WINDOW_EXPIRED' => '已超过消息撤回时限。',
    'FIXTURE_REQUIRED' => '此操作需要服务端开启联调模式。',
    'LOCAL_STATE_UNAVAILABLE' => '无法保存或读取本地待发记录。',
    'RETRY_PREVIOUS_MESSAGE' => '请先重试上一条待发消息。',
    'DEVICE_KEY_MISSING' => '找不到此设备的身份密钥，请重新授权设备。',
    'INVITE_WRONG_SERVER' => '此邀请属于另一台服务器，请先切换服务器。',
    'INSTANCE_KEY_REQUIRED' => '此服务器需要有效的访问密钥。请在服务器列表中输入地址并更新密钥。',
    'INSTANCE_CHANGED' => '此地址的服务器身份已更改，连接已停止。',
    'MLS_UNAVAILABLE' => '当前端或服务器无法建立加密会话。',
    'MLS_ADMIN_REQUIRED' => '请先将接任者设为管理员，打开加密会话并完成成员密钥同步后，再转让所有权。',
    'MLS_TRUST_REQUIRED' => '请核对新设备的身份指纹。',
    'MLS_PENDING' => '正在等待成员设备或群密钥更新，可稍后重试。',
    'MLS_INVALID' => '加密消息或成员身份校验失败。',
    'MLS_STORAGE' => '无法访问此设备的加密会话状态。',
    'NETWORK' => '无法连接服务，请检查网络后重试。',
    'CONFIGURATION' => '请配置 HTTPS 服务地址或本地调试地址。',
    _ when status == 401 || status == 403 => '当前会话无法访问，请重新登录。',
    _ => '请求未完成，请稍后重试。',
  };
}

class ImApi {
  static final _phoneNumber = RegExp(r'^\+[1-9][0-9]{1,14}$');
  final _usernames = Expando<Map<String, Future<String?>>>();
  ImApi({
    required this.baseUri,
    required this.allowFixture,
    this.enableRealtime = false,
    this.enableOfflineCache = false,
    this.localState,
    this.instanceId,
    String? accessKey,
    this.signedDevices = false,
    this.supportsMls = false,
    this.legacyFixtureStorage = false,
    HttpClient? client,
  }) : _client = client ?? HttpClient() {
    if (baseUri.host.isEmpty ||
        baseUri.authority.contains('@') ||
        baseUri.hasQuery ||
        baseUri.hasFragment ||
        (baseUri.path.isNotEmpty && baseUri.path != '/') ||
        (baseUri.scheme != 'https' &&
            !(allowFixture &&
                baseUri.scheme == 'http' &&
                _localDevHosts.contains(baseUri.host)))) {
      throw const ImApiError('CONFIGURATION');
    }
    if (signedDevices &&
        (allowFixture || baseUri.scheme != 'https' || instanceId == null)) {
      throw const ImApiError('CONFIGURATION');
    }
    updateAccessKey(accessKey);
    _client.connectionTimeout = const Duration(seconds: 8);
  }

  static const _localDevHosts = {'localhost', '127.0.0.1', '::1', '10.0.2.2'};
  static const _timeout = Duration(seconds: 12);
  final Uri baseUri;
  final String? instanceId;
  String? _accessKey;
  void updateAccessKey(String? key) {
    if (key != null &&
        (instanceId == null ||
            baseUri.scheme != 'https' ||
            !RegExp(r'^[A-Za-z0-9_-]{43}$').hasMatch(key)))
      throw const ImApiError('CONFIGURATION');
    _accessKey = key;
  }

  final bool signedDevices;
  final bool supportsMls;
  final _mls = <String, Future<MlsClient>>{};
  String get defaultChatMode => signedDevices ? 'MLS_1' : 'CLOUD';
  final bool legacyFixtureStorage;
  String get storageScope => instanceId == null || legacyFixtureStorage
      ? baseUri.origin
      : '${baseUri.origin}|$instanceId';
  String _secureKey(String type, String key) =>
      'blackhole-' +
      sha256.convert(utf8.encode('$storageScope|$type|$key')).toString();
  final _identityLoads = <String, Future<DeviceIdentity>>{};
  Future<DeviceIdentity> _identity(String device, {bool create = false}) async {
    final loading = _identityLoads.putIfAbsent(
      device,
      () => DeviceIdentity.load(_secureKey('ed25519', device), create: create),
    );
    try {
      return await loading;
    } catch (_) {
      _identityLoads.remove(device);
      rethrow;
    }
  }

  Future<String> deviceFingerprint(String id) async =>
      (await _identity(id)).fingerprint;

  Future<JsonObject> discover() => _request('GET', '/v1/instance');
  void _pin(HttpClientRequest request, Uri target) {
    if (target.origin != baseUri.origin)
      throw const ImApiError('INVALID_RESPONSE');
    if (_accessKey case final key?) request.headers.set('X-IM-Access-Key', key);
    if (instanceId != null) request.headers.set('X-IM-Instance', instanceId!);
  }

  final bool allowFixture;
  final bool enableRealtime;
  final bool enableOfflineCache;
  void Function(Session)? onAccountDisabled;
  final Future<Directory> Function()? localState;
  final HttpClient _client;
  late final ChatCache? _cache =
      enableOfflineCache &&
          (allowFixture || signedDevices) &&
          localState != null
      ? ChatCache(localState!, storageScope)
      : null;
  int _cacheEpoch = 0;
  String? _cachedAccessToken;
  bool get supportsOfflineCache => _cache != null;
  bool hasCachedSession(Session session) =>
      _cache != null && _cachedAccessToken == session.accessToken;
  final _fixtureDevices = <String, String>{};
  Session? _rotatedSession;
  String? _refreshFamily;
  final _refreshing = <String, Future<void>>{};
  final _submittingDrafts = <String>{};
  final _videoChunks = <String, Uint8List>{};
  int _videoGeneration = 0;

  String _cacheOwner(Session session) => sha256
      .convert(utf8.encode('$storageScope|${session.deviceId}'))
      .toString();

  Future<T?> _cacheAccess<T>(Future<T?> Function(ChatCache cache) work) async {
    final cache = _cache;
    if (cache == null) return null;
    try {
      return await work(cache);
    } on Exception {
      // A disposable cache must not block online requests.
      return null;
    }
  }

  Future<Session?> restoreSession() async {
    final raw = await _cacheAccess((cache) => cache.session());
    if (raw == null) return null;
    try {
      final session = Session.fromJson(raw);
      if (session.status != DeviceStatus.active &&
          !(signedDevices && session.status == DeviceStatus.pending))
        return null;
      _cachedAccessToken = session.accessToken;
      return session;
    } on Exception {
      return null;
    }
  }

  Future<void> rememberSession(Session session) async {
    if (session.status != DeviceStatus.active &&
        !(signedDevices && session.status == DeviceStatus.pending))
      return;
    _cachedAccessToken = session.accessToken;
    await _persistSession(
      _effectiveSession(session).withStatus(session.status),
    );
  }

  Future<void> _persistSession(Session active) async {
    await _cacheAccess(
      (cache) => cache.saveSession({
        'access_token': active.accessToken,
        'refresh_token': active.refreshToken,
        'device_id': active.deviceId,
        'device_status': active.status == DeviceStatus.active
            ? 'ACTIVE'
            : 'PENDING_VERIFICATION',
      }),
    );
  }

  Future<void> _forgetCachedSession(Session session) async {
    _cacheEpoch++;
    _cachedAccessToken = null;
    await Future.wait([
      _cacheAccess((cache) => cache.saveSession(null)),
      _cacheAccess((cache) => cache.clear(_cacheOwner(session))),
    ]);
  }

  Future<JsonObject?> cachedConversations(Session session) => _cachedRead(
    session,
    (cache) => cache.conversations(_cacheOwner(session)),
  );

  Future<JsonObject?> cachedHistory(Session session, String conversation) =>
      _cachedRead(
        session,
        (cache) => cache.history(_cacheOwner(session), conversation),
      );

  Future<JsonObject?> _cachedRead(
    Session session,
    Future<JsonObject?> Function(ChatCache) read,
  ) async {
    if (!hasCachedSession(session)) return null;
    final epoch = _cacheEpoch;
    final result = await _cacheAccess(read);
    return hasCachedSession(session) && epoch == _cacheEpoch ? result : null;
  }

  Future<void> clearMediaCache(Session session) async {
    _cacheEpoch++;
    _videoGeneration++;
    _videoChunks.clear();
    await _cacheAccess((cache) => cache.clearMedia(_cacheOwner(session)));
  }

  Future<void> rememberRoomBan(Session session, String conversation) async {
    if (!hasCachedSession(session)) return;
    _cacheEpoch++;
    await _cacheAccess(
      (cache) =>
          cache.invalidate(_cacheOwner(session), conversation, banned: true),
    );
  }

  Future<void> invalidateCachedHistory(Session session) async {
    _cacheEpoch++;
    await _cacheAccess((cache) => cache.reset(_cacheOwner(session)));
  }

  Future<void> removeCachedMessage(
    Session session,
    String conversation,
    String message, {
    required bool recall,
  }) async {
    if (!hasCachedSession(session)) return;
    _cacheEpoch++;
    await _cacheAccess(
      (cache) => cache.removeMessage(
        _cacheOwner(session),
        conversation,
        message,
        recall,
      ),
    );
  }

  void close() {
    for (final token in _mls.keys.toList()) {
      unawaited(_closeMls(token));
    }
    _videoGeneration++;
    _videoChunks.clear();
    _client.close(force: true);
    unawaited(_cacheAccess((cache) => cache.close()));
  }

  Future<JsonObject> _request(
    String method,
    String path, {
    Map<String, String>? query,
    JsonObject? body,
    Session? session,
    bool retry = true,
    void Function(HttpHeaders)? receivedHeaders,
  }) async {
    try {
      final uri = baseUri.replace(path: path, queryParameters: query);
      final request = await _client.openUrl(method, uri).timeout(_timeout);
      _pin(request, uri);
      final bearer = session == null ? null : realtimeToken(session);
      request.followRedirects = false;
      request.headers.set(HttpHeaders.acceptHeader, 'application/json');
      if (bearer != null) {
        request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $bearer');
      }
      if (body != null) {
        request.headers.contentType = ContentType.json;
        request.write(jsonEncode(body));
      }
      final response = await request.close().timeout(
        _timeout,
        onTimeout: () {
          request.abort();
          throw TimeoutException('Request timed out');
        },
      );
      if (response.statusCode == HttpStatus.noContent) {
        await response.drain<void>().timeout(_timeout);
        return {};
      }
      final raw = await utf8.decoder.bind(response).join().timeout(_timeout);
      final decoded = jsonDecode(raw);
      if (decoded is! JsonObject) {
        throw ImApiError('INVALID_RESPONSE', status: response.statusCode);
      }
      if (response.statusCode < 200 || response.statusCode > 299) {
        final error = decoded['error'];
        if (response.statusCode == 404 &&
            error == 'Not Found' &&
            decoded['message'] == 'Cannot $method $path') {
          throw const ImApiError('ROUTE_NOT_FOUND', status: 404);
        }
        if (retry &&
            (allowFixture || signedDevices) &&
            session != null &&
            response.statusCode == HttpStatus.unauthorized &&
            error is JsonObject &&
            error['code'] == 'TOKEN_EXPIRED' &&
            _effectiveSession(session).refreshToken != null) {
          if (bearer == realtimeToken(session))
            await _refreshFixtureSession(session);
          return await _request(
            method,
            path,
            body: body,
            query: query,
            session: session,
            retry: false,
            receivedHeaders: receivedHeaders,
          );
        }
        throw ImApiError(
          error is JsonObject && error['code'] is String
              ? error['code'] as String
              : 'REQUEST_FAILED',
          status: response.statusCode,
          challengedInstance:
              response.statusCode == 401 &&
                  error is JsonObject &&
                  error['code'] == 'INSTANCE_KEY_REQUIRED'
              ? response.headers.value('X-IM-Instance')?.toLowerCase()
              : null,
          retryAfter: response.statusCode == HttpStatus.tooManyRequests
              ? int.tryParse(
                  response.headers.value(HttpHeaders.retryAfterHeader) ?? '',
                )
              : null,
        );
      }
      final data = decoded['data'];
      if (data is! JsonObject) throw const ImApiError('INVALID_RESPONSE');
      receivedHeaders?.call(response.headers);
      return data;
    } on ImApiError catch (error) {
      if (session != null && error.code == 'ACCOUNT_DISABLED') {
        onAccountDisabled?.call(session);
      }
      rethrow;
    } on TimeoutException {
      throw const ImApiError('NETWORK');
    } on IOException {
      throw const ImApiError('NETWORK');
    } on FormatException {
      throw const ImApiError('INVALID_RESPONSE');
    }
  }

  Session _effectiveSession(Session session) =>
      _refreshFamily == session.accessToken
      ? _rotatedSession ?? session
      : session;

  String realtimeToken(Session session) =>
      _effectiveSession(session).accessToken;

  Future<void> _refreshFixtureSession(Session original) {
    if (_refreshFamily != original.accessToken) {
      _refreshFamily = original.accessToken;
      _rotatedSession = null;
    }
    final family = original.accessToken;
    return _refreshing[family] ??=
        (() async {
          final current = _effectiveSession(original);
          final proof = await _fixtureProof('REFRESH', current.deviceId);
          final data = await _request(
            'POST',
            '/v1/auth/refresh',
            body: {
              'refresh_token': current.refreshToken,
              'device_proof': proof,
            },
          );
          final refreshed = Session.fromJson(data);
          if (refreshed.deviceId != original.deviceId) {
            throw const ImApiError('INVALID_RESPONSE');
          }
          if (_refreshFamily == original.accessToken) {
            _rotatedSession = refreshed;
            if (hasCachedSession(original)) await _persistSession(refreshed);
          }
        })().whenComplete(() {
          _refreshing.remove(family);
        });
  }

  Future<bool> requiresRegistrationInvite() async {
    final instance = await discover();
    return instance['access_mode'] == 'INVITE';
  }

  Future<({String id, int resendAfter})> requestSms(
    String phone, {
    String? inviteCode,
  }) async {
    final data = await _request(
      'POST',
      '/v1/auth/sms-verifications',
      body: {
        'phone_number': phone,
        if (inviteCode != null && inviteCode.isNotEmpty)
          'invite_code': inviteCode,
      },
    );
    final wait = data['resend_after_seconds'];
    return (
      id: stringField(data, 'verification_id'),
      resendAfter: wait is int && wait >= 0 ? wait : 60,
    );
  }

  Future<void> register(
    String id,
    String code,
    String user,
    String password,
  ) async {
    await _request(
      'POST',
      '/v1/auth/register',
      body: {
        'verification_id': id,
        'verification_code': code,
        'username': user,
        'password': password,
      },
    );
  }

  Future<Session> login(String phone, String password) async {
    if (!_phoneNumber.hasMatch(phone))
      throw const ImApiError('REQUEST_INVALID');
    final device =
        _fixtureDevices[phone] ??
        (allowFixture || signedDevices
            ? await _readLocal('device', phone)
            : null);
    final body = <String, dynamic>{
      'username_or_phone': phone,
      'password': password,
      'device_name': Platform.isIOS ? 'Black Hole iOS' : 'Black Hole Android',
    };
    if ((allowFixture || signedDevices) && device != null) {
      if (!signedDevices) await requireFixtureServer();
      body['device_id'] = device;
      body['device_proof'] = await _fixtureProof('LOGIN', device);
    }
    try {
      final session = Session.fromJson(
        await _request('POST', '/v1/auth/login', body: body),
      );
      if (signedDevices && device == null) {
        await _writeLocal('enrolling', session.deviceId, phone);
      } else if (allowFixture || signedDevices) {
        _fixtureDevices[phone] = session.deviceId;
        await _writeLocal('device', phone, session.deviceId);
      }
      return session;
    } on ImApiError catch (error) {
      if (error.code == 'DEVICE_REVOKED') {
        _fixtureDevices.remove(phone);
        await _writeLocal('device', phone, null);
      }
      rethrow;
    }
  }

  Future<void> registerPush(
    Session session, {
    required String platform,
    required String token,
  }) async {
    if (!signedDevices || session.status != DeviceStatus.active)
      throw const ImApiError('DEVICE_NOT_VERIFIED');
    await _request(
      'PUT',
      '/v1/devices/me/push-registration',
      session: session,
      body: {
        'platform': platform,
        'provider': platform == 'IOS' ? 'APNS' : 'FCM',
        'token': token,
      },
    );
  }

  Future<void> unregisterPush(Session session) =>
      _request('DELETE', '/v1/devices/me/push-registration', session: session);
  String pushPreferenceKey(Session session) =>
      _secureKey('push-notifications', session.deviceId);

  Future<void> logout(Session session, {bool localOnly = false}) async {
    _videoGeneration++;
    _videoChunks.clear();
    try {
      await Future.wait([
        _forgetCachedSession(session),
        _closeMls(session.accessToken),
      ]);
      if (!localOnly) {
        await _request('POST', '/v1/auth/logout', session: session);
      }
    } finally {
      if (_refreshFamily == session.accessToken) {
        _refreshFamily = null;
        _rotatedSession = null;
      }
    }
  }

  String _devicePath(Session session) =>
      '/v1/devices/${session.deviceId}/verification';

  Future<JsonObject> verification(Session session) async {
    final result = await _request(
      'GET',
      _devicePath(session),
      session: session,
    );
    if (signedDevices && result['verification_id'] != null) {
      final local = await deviceFingerprint(session.deviceId);
      if (result['fingerprint'] != null && result['fingerprint'] != local) {
        throw const ImApiError('VERIFICATION_INVALID');
      }
      await _rememberEnrollment(session);
      return {...result, 'fingerprint': local};
    }
    return result;
  }

  Future<void> _rememberEnrollment(Session session) async {
    final phone = await _readLocal('enrolling', session.deviceId);
    if (phone == null) return;
    await _writeLocal('device', phone, session.deviceId);
    _fixtureDevices[phone] = session.deviceId;
    await _writeLocal('enrolling', session.deviceId, null);
  }

  Future<JsonObject> requireFixtureServer() async {
    if (!allowFixture) throw const ImApiError('FIXTURE_REQUIRED');
    final health = await _request('GET', '/healthz');
    if (health['fixture_mode'] != true)
      throw const ImApiError('FIXTURE_REQUIRED');
    return health;
  }

  Future<String> requestRecoveryEmail(Session session, String email) async {
    if (!signedDevices) await requireFixtureServer();
    return stringField(
      await _request(
        'POST',
        '/v1/auth/recovery-email/verifications',
        session: session,
        body: {'email': email},
      ),
      'verification_id',
    );
  }

  Future<void> bindRecoveryEmail(
    Session session,
    String id,
    String code,
  ) async {
    if (!signedDevices) await requireFixtureServer();
    final proof = await _fixtureProof('MANAGE_RECOVERY', session.deviceId);
    await _request(
      'PUT',
      '/v1/auth/recovery-email',
      session: session,
      body: {
        'verification_id': id,
        'verification_code': code,
        'device_proof': proof,
      },
    );
  }

  Future<String> issueRecoveryCode(Session session) async {
    if (!signedDevices) await requireFixtureServer();
    final proof = await _fixtureProof('MANAGE_RECOVERY', session.deviceId);
    return stringField(
      await _request(
        'POST',
        '/v1/auth/recovery-codes',
        session: session,
        body: {'device_proof': proof},
      ),
      'recovery_code',
    );
  }

  Future<String> requestPasswordReset(String phone) async {
    if (!_phoneNumber.hasMatch(phone))
      throw const ImApiError('REQUEST_INVALID');
    if (!signedDevices) await requireFixtureServer();
    return stringField(
      await _request(
        'POST',
        '/v1/auth/password-resets',
        body: {'username_or_phone': phone},
      ),
      'verification_id',
    );
  }

  Future<void> confirmPasswordReset(
    String id,
    String code,
    String password,
  ) async {
    if (!signedDevices) await requireFixtureServer();
    await _request(
      'POST',
      '/v1/auth/password-resets/confirm',
      body: {
        'verification_id': id,
        'verification_code': code,
        'new_password': password,
      },
    );
  }

  Future<JsonObject> activateFixtureDevice(Session session) async {
    if (signedDevices) {
      final identity = await _identity(session.deviceId, create: true);
      final proof = await _fixtureProof(
        'REGISTER_DEVICE',
        session.deviceId,
        binding: [identity.fingerprint],
      );
      final result = await _request(
        'PUT',
        _devicePath(session),
        session: session,
        body: {
          'public_identity': base64Encode(identity.identity),
          'device_proof': proof,
        },
      );
      await _rememberEnrollment(session);
      return {...result, 'fingerprint': identity.fingerprint};
    }
    await requireFixtureServer();
    final proof = await _fixtureProof('REGISTER_DEVICE', session.deviceId);
    final random = Random.secure();
    final fixtureIdentity = base64Encode(
      List.generate(32, (_) => random.nextInt(256)),
    );
    return _request(
      'PUT',
      _devicePath(session),
      session: session,
      body: {'public_identity': fixtureIdentity, 'device_proof': proof},
    );
  }

  Future<void> approveFixtureDevice(
    Session session,
    String device,
    String verificationId, {
    String? fingerprint,
  }) async {
    if (!signedDevices) await requireFixtureServer();
    if (signedDevices && !RegExp(r'^[0-9a-f]{64}$').hasMatch(fingerprint ?? ''))
      throw const ImApiError('REQUEST_INVALID');
    final proof = await _fixtureProof(
      'APPROVE_DEVICE',
      device,
      signer: session.deviceId,
      binding: [verificationId, ?fingerprint],
    );
    await _request(
      'POST',
      '/v1/devices/${Uri.encodeComponent(device)}/verify',
      session: session,
      body: {'verification_id': verificationId, 'approval_proof': proof},
    );
  }

  Future<JsonObject> _fixtureProof(
    String purpose,
    String deviceId, {
    String? signer,
    List<String> binding = const [],
  }) async {
    final challenge = await _request(
      'POST',
      '/v1/auth/device-challenges',
      body: {'purpose': purpose, 'device_id': deviceId},
    );
    if (signedDevices) {
      final identity = await _identity(signer ?? deviceId);
      return identity.prove(
        challenge,
        purpose,
        signer ?? deviceId,
        deviceId,
        binding,
      );
    }
    return {
      'challenge_id': stringField(challenge, 'challenge_id'),
      'payload': stringField(challenge, 'nonce'),
    };
  }

  Future<JsonObject> devices(Session session, {String? page}) =>
      _request('GET', '/v1/devices', session: session, query: _page(page));

  Future<void> revoke(Session session, String id) => _request(
    'DELETE',
    '/v1/devices/${Uri.encodeComponent(id)}',
    session: session,
  );

  Future<JsonObject> conversationSummaries(Session session, {String? page}) =>
      _request('GET', '/v1/conversations', session: session, query: _page(page));

  Future<JsonObject> conversations(Session session, {String? page}) async {
    final epoch = _cacheEpoch;
    final result = await _withUsernames(
      session,
      await conversationSummaries(session, page: page),
      userKey: 'peer_user_id',
      nameKey: 'peer_username',
    );
    if (page == null && hasCachedSession(session)) {
      await _cacheAccess(
        (cache) => cache.saveConversations(
          _cacheOwner(session),
          result,
          () => epoch == _cacheEpoch && hasCachedSession(session),
        ),
      );
    }
    return result;
  }

  Future<JsonObject> contacts(Session session, {String? page}) =>
      _request('GET', '/v1/contacts', session: session, query: _page(page));

  DateTime? _callServerTime;
  final _callClock = Stopwatch();

  DateTime? get callServerTime => _callServerTime?.add(_callClock.elapsed);

  void _recordCallTime(HttpHeaders headers) {
    final raw = headers.value(HttpHeaders.dateHeader);
    try {
      _callServerTime = raw == null ? null : HttpDate.parse(raw);
    } on HttpException {
      _callServerTime = null;
    }
    _callClock
      ..reset()
      ..start();
  }

  Future<JsonObject> activeCall(
    Session session, {
    String? conversation,
  }) => _request(
    'GET',
    conversation == null
        ? '/v1/calls/active'
        : '/v1/conversations/${Uri.encodeComponent(conversation)}/calls/active',
    session: session,
    receivedHeaders: _recordCallTime,
  );

  Future<JsonObject> callHistory(Session session, {String? page}) =>
      _request('GET', '/v1/calls', session: session, query: _page(page));

  Future<JsonObject> startCall(
    Session session,
    String conversation,
    String request,
    String mode,
  ) => _request(
    'POST',
    '/v1/conversations/${Uri.encodeComponent(conversation)}/calls',
    session: session,
    body: {'client_request_id': request, 'media_mode': mode},
  );

  Future<JsonObject> callAction(
    Session session,
    String call,
    String request,
    String action, {
    String? user,
  }) => _request(
    'POST',
    '/v1/calls/${Uri.encodeComponent(call)}/actions',
    session: session,
    body: {'client_request_id': request, 'action': action, 'user_id': ?user},
  );

  Future<JsonObject> callMediaToken(Session session, String call) => _request(
    'POST',
    '/v1/calls/${Uri.encodeComponent(call)}/media-token',
    session: session,
  );

  Future<JsonObject> userProfile(Session session, {String? user}) async {
    final epoch = _cacheEpoch;
    final key = user ?? 'me';
    final owner = _cacheOwner(session);
    bool current() => _cacheEpoch == epoch && hasCachedSession(session);
    try {
      final profile = await _request(
        'GET',
        user == null
            ? '/v1/users/me'
            : '/v1/users/${Uri.encodeComponent(user)}/profile',
        session: session,
      );
      if (current()) {
        await _cacheAccess(
          (cache) => cache.saveProfile(owner, key, profile, current),
        );
      }
      return profile;
    } on ImApiError catch (error) {
      if (current() && error.code == 'NETWORK') {
        final profile = await _cacheAccess(
          (cache) => cache.profile(owner, key),
        );
        if (profile != null && current()) return profile;
      } else if (current() && error.status == 404) {
        await _cacheAccess((cache) => cache.removeProfile(owner, key));
      }
      rethrow;
    }
  }

  Future<JsonObject> updateProfile(Session session, JsonObject patch) async {
    final epoch = _cacheEpoch;
    final result = await _request(
      'PATCH',
      '/v1/users/me',
      session: session,
      body: patch,
    );
    bool current() => _cacheEpoch == epoch && hasCachedSession(session);
    if (current()) {
      await _cacheAccess(
        (cache) =>
            cache.saveProfile(_cacheOwner(session), 'me', result, current),
      );
    }
    return result;
  }

  Future<void> removeContact(Session session, String user) => _request(
    'DELETE',
    '/v1/contacts/${Uri.encodeComponent(user)}',
    session: session,
  );

  Future<JsonObject> blocks(Session session, {String? page}) async =>
      _withUsernames(
        session,
        await _request(
          'GET',
          '/v1/blocks',
          session: session,
          query: _page(page),
        ),
      );

  Future<JsonObject> _withUsernames(
    Session session,
    JsonObject page, {
    String userKey = 'user_id',
    String nameKey = 'username',
  }) async {
    final rows = resultItems(page);
    final cache = _usernames[session] ??= {};
    Future<JsonObject> resolve(JsonObject row) async {
      final user = row[userKey];
      final username = row[nameKey];
      if (user is! String ||
          user.isEmpty ||
          (username is String && username.isNotEmpty)) {
        return row;
      }
      final lookup = cache.putIfAbsent(user, () async {
        try {
          final matches = resultItems(await searchUser(session, user));
          for (final match in matches) {
            final name = match['username'];
            if (match['user_id'] == user && name is String && name.isNotEmpty)
              return name;
          }
        } on ImApiError {
          // A missing profile or lookup failure should not hide the original list.
        }
        return null;
      });
      final name = await lookup;
      if (name != null) return {...row, nameKey: name};
      if (identical(cache[user], lookup)) cache.remove(user);
      return row;
    }

    final items = <JsonObject>[];
    for (var start = 0; start < rows.length; start += 8) {
      items.addAll(await Future.wait(rows.skip(start).take(8).map(resolve)));
    }
    return {...page, 'items': items};
  }

  Future<void> setBlocked(Session session, String user, bool blocked) =>
      _request(
        blocked ? 'PUT' : 'DELETE',
        '/v1/blocks/${Uri.encodeComponent(user)}',
        session: session,
      );

  Future<JsonObject> updateConversationSettings(
    Session session,
    String conversation, {
    bool? pinned,
    bool? muted,
  }) => _request(
    'PATCH',
    '/v1/conversations/${Uri.encodeComponent(conversation)}/settings',
    session: session,
    body: {
      if (pinned != null) 'pinned': pinned,
      if (muted != null) 'muted': muted,
    },
  );

  String _groupPath(String group) => '/v1/groups/${Uri.encodeComponent(group)}';

  Future<JsonObject> createGroup(
    Session session,
    String name,
    String description, {
    String type = 'GROUP',
  }) => _request(
    'POST',
    '/v1/groups',
    session: session,
    body: {
      'name': name,
      'description': description,
      'type': type,
      ..._newRoomMode(defaultChatMode),
    },
  );

  JsonObject _newRoomMode(String mode) {
    if (mode == 'MLS_1') {
      if (!supportsMls || !signedDevices)
        throw const ImApiError('MLS_UNAVAILABLE');
      return {'encryption_mode': 'E2EE', 'crypto_protocol': 'MLS_1'};
    }
    if (mode != 'CLOUD' && (mode != 'E2EE' || !allowFixture))
      throw const ImApiError('REQUEST_INVALID');
    return {'encryption_mode': mode};
  }

  Future<JsonObject> roomTopics(Session session, String group) =>
      _request('GET', '${_groupPath(group)}/topics', session: session);
  Future<void> createRoomTopic(
    Session session,
    String group,
    String name,
  ) async {
    await _request(
      'POST',
      '${_groupPath(group)}/topics',
      session: session,
      body: {'name': name},
    );
  }

  Future<JsonObject> roomRequests(Session session, String group) =>
      _request('GET', '${_groupPath(group)}/requests', session: session);
  Future<void> decideRoomRequest(
    Session session,
    String group,
    String user,
    String decision,
  ) async {
    await _request(
      'POST',
      '${_groupPath(group)}/requests/${Uri.encodeComponent(user)}/decision',
      session: session,
      body: {'decision': decision},
    );
  }

  Future<JsonObject> discussionFor(Session session, String messageId) =>
      _request(
        'GET',
        '/v1/messages/${Uri.encodeComponent(messageId)}/discussion',
        session: session,
      );

  Future<JsonObject> discoverRooms(Session session, String query) => _request(
    'GET',
    '/v1/room-directory',
    session: session,
    query: {'q': query},
  );
  String roomInviteLink(String token) => Uri(
    scheme: 'blackhole',
    host: 'invite',
    path: '/$token',
    queryParameters: signedDevices && instanceId != null
        ? {'instance': instanceId!}
        : null,
  ).toString();

  String? roomInviteToken(String input) {
    final tokenPattern = RegExp(r'^[\w-]{32}$');
    if (tokenPattern.hasMatch(input)) return input;
    final link = Uri.tryParse(input);
    if (link == null || !link.hasScheme) return null;
    if (link.scheme != 'blackhole' ||
        link.authority != 'invite' ||
        link.pathSegments.length != 1 ||
        !tokenPattern.hasMatch(link.pathSegments.single) ||
        link.hasFragment)
      throw const ImApiError('REQUEST_INVALID');
    if (link.hasQuery) {
      final id = link.queryParametersAll['instance'];
      if (link.queryParametersAll.length != 1 ||
          id == null ||
          id.length != 1 ||
          id.single.isEmpty)
        throw const ImApiError('REQUEST_INVALID');
      if (id.single != instanceId)
        throw const ImApiError('INVITE_WRONG_SERVER');
    }
    return link.pathSegments.single;
  }

  Future<JsonObject> previewRoomLink(Session session, String token) => _request(
    'GET',
    '/v1/room-links/${Uri.encodeComponent(token)}',
    session: session,
  );
  Future<JsonObject> joinRoom(
    Session session, {
    String? group,
    String? token,
  }) => _request(
    'POST',
    token != null
        ? '/v1/room-links/${Uri.encodeComponent(token)}/join'
        : '${_groupPath(group!)}/join',
    session: session,
  );
  Future<JsonObject> createRoomLink(Session session, String group) => _request(
    'POST',
    '${_groupPath(group)}/links',
    session: session,
    body: {'hours': 24},
  );
  Future<void> revokeRoomLinks(Session session, String group) async {
    await _request('DELETE', '${_groupPath(group)}/links', session: session);
  }

  Future<void> configureRoom(
    Session session,
    String group,
    JsonObject changes,
  ) async {
    await _request(
      'PATCH',
      '${_groupPath(group)}/settings',
      session: session,
      body: changes,
    );
  }

  Future<void> pinRoomMessage(
    Session session,
    String group,
    String message,
  ) async {
    await _request(
      'PUT',
      '${_groupPath(group)}/pin',
      session: session,
      body: {'message_id': message},
    );
  }

  Future<JsonObject> message(Session session, String message) => _request(
    'GET',
    '/v1/messages/${Uri.encodeComponent(message)}',
    session: session,
  );
  Future<void> editChannelPost(
    Session session,
    String message,
    String content,
  ) async {
    await _request(
      'PATCH',
      '/v1/messages/${Uri.encodeComponent(message)}/post',
      session: session,
      body: {'content': content},
    );
  }

  Future<JsonObject> groupDetail(Session session, String group) =>
      _request('GET', _groupPath(group), session: session);

  Future<JsonObject> report(
    Session session,
    String targetType,
    String targetId,
    String reason, {
    String? consentedEvidence,
  }) => _request(
    'POST',
    '/v1/reports',
    session: session,
    body: {
      'target_type': targetType,
      'target_id': targetId,
      'reason': reason,
      if (consentedEvidence != null) ...{
        'evidence_text': consentedEvidence,
        'consent': true,
      },
    },
  );

  Future<JsonObject> reportStatus(Session session, String id) => _request(
    'GET',
    '/v1/reports/${Uri.encodeComponent(id)}',
    session: session,
  );

  Future<JsonObject> groupMembers(Session session, String group) async =>
      _withUsernames(
        session,
        await _request(
          'GET',
          '${_groupPath(group)}/members',
          session: session,
          query: {'limit': '200'},
        ),
      );

  Future<JsonObject> inviteGroupMember(
    Session session,
    String group,
    String user,
  ) => _request(
    'POST',
    '${_groupPath(group)}/members',
    session: session,
    body: {'user_id': user},
  );

  Future<JsonObject> groupInvites(Session session, {String? page}) => _request(
    'GET',
    '/v1/group-invites',
    session: session,
    query: _page(page),
  );

  Future<JsonObject> decideGroupInvite(
    Session session,
    String invite,
    bool accept,
  ) => _request(
    'POST',
    '/v1/group-invites/${Uri.encodeComponent(invite)}/decision',
    session: session,
    body: {'decision': accept ? 'ACCEPT' : 'REJECT'},
  );

  Future<void> removeGroupMember(Session session, String group, String user) =>
      _request(
        'DELETE',
        '${_groupPath(group)}/members/${Uri.encodeComponent(user)}',
        session: session,
      );

  Future<JsonObject> setGroupMemberRole(
    Session session,
    String group,
    String user,
    String role,
  ) => _request(
    'PUT',
    '${_groupPath(group)}/members/${Uri.encodeComponent(user)}/role',
    session: session,
    body: {'role': role},
  );

  Future<JsonObject> transferGroup(
    Session session,
    String group,
    String user,
  ) => _request(
    'POST',
    '${_groupPath(group)}/transfer',
    session: session,
    body: {'new_owner_user_id': user},
  );

  Future<JsonObject> recallMessage(Session session, String message) => _request(
    'POST',
    '/v1/messages/${Uri.encodeComponent(message)}/recall',
    session: session,
  );

  Future<void> deleteMessageView(Session session, String message) => _request(
    'DELETE',
    '/v1/messages/${Uri.encodeComponent(message)}/view',
    session: session,
  );

  Future<JsonObject> searchUser(Session session, String account) => _request(
    'GET',
    '/v1/users/search',
    query: {'q': account},
    session: session,
  );

  Future<void> invite(Session session, String user) => _request(
    'POST',
    '/v1/friend-requests',
    session: session,
    body: {'target_user_id': user},
  );

  Future<JsonObject> requests(
    Session session, {
    String? page,
    bool outgoing = false,
  }) => _request(
    'GET',
    '/v1/friend-requests',
    session: session,
    query: {
      'direction': outgoing ? 'OUTBOUND' : 'INBOUND',
      'state': 'PENDING',
      ..._page(page),
    },
  );

  Future<void> decideRequest(Session session, String id, bool accept) =>
      _decideRequest(session, id, accept ? 'ACCEPT' : 'REJECT');

  Future<void> cancelRequest(Session session, String id) =>
      _decideRequest(session, id, 'CANCEL');

  Future<void> _decideRequest(Session session, String id, String decision) =>
      _request(
        'POST',
        '/v1/friend-requests/${Uri.encodeComponent(id)}/decision',
        session: session,
        body: {'decision': decision},
      );

  Future<String> openDirect(
    Session session,
    String peer, {
    String encryptionMode = '',
  }) async => stringField(
    await _request(
      'POST',
      '/v1/conversations',
      session: session,
      body: {
        'type': 'DIRECT',
        'peer_user_id': peer,
        ..._newRoomMode(
          encryptionMode.isEmpty ? defaultChatMode : encryptionMode,
        ),
      },
    ),
    'conversation_id',
  );

  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
    String? topicId,
    String? replyTo,
  }) async {
    final epoch = _cacheEpoch;
    try {
      final page = await _request(
        'GET',
        '/v1/conversations/${Uri.encodeComponent(conversation)}/messages',
        session: session,
        query: {
          'limit': '50',
          if (before != null) 'before_seq': before,
          if (topicId != null) 'topic_id': topicId,
          if (replyTo != null) 'reply_to': replyTo,
        },
      );
      final rows = resultItems(page);
      if (hasCachedSession(session) &&
          before == null &&
          topicId == null &&
          replyTo == null &&
          rows.every((row) => row['encryption_mode'] == 'CLOUD')) {
        await _cacheAccess(
          (cache) => cache.saveHistory(
            _cacheOwner(session),
            conversation,
            page,
            () => epoch == _cacheEpoch && hasCachedSession(session),
          ),
        );
      }
      return page;
    } on ImApiError catch (error) {
      if (error.code == 'ROOM_BANNED') {
        await rememberRoomBan(session, conversation);
      } else if (hasCachedSession(session) &&
          (error.status == 403 || error.status == 404)) {
        _cacheEpoch++;
        await _cacheAccess(
          (cache) => cache.invalidate(_cacheOwner(session), conversation),
        );
      }
      rethrow;
    }
  }

  Future<JsonObject> syncEvents(Session session, String cursor) => _request(
    'GET',
    '/v1/sync',
    session: session,
    query: {'cursor': cursor, 'limit': '100'},
  );

  Future<JsonObject> syncSnapshot(Session session, {String? page}) => _request(
    'GET',
    '/v1/sync/snapshot',
    session: session,
    query: {'limit': '100', ..._page(page)},
  );

  Future<WebSocket> connectRealtime() async {
    final random = Random.secure();
    final key = base64Encode(List.generate(16, (_) => random.nextInt(256)));
    final target = baseUri.replace(path: '/v1/ws');
    final request = await _client.getUrl(target);
    _pin(request, target);
    request.followRedirects = false;
    request.headers
      ..set(HttpHeaders.connectionHeader, 'Upgrade')
      ..set(HttpHeaders.upgradeHeader, 'websocket')
      ..set('Sec-WebSocket-Version', '13')
      ..set('Sec-WebSocket-Key', key);
    final response = await request.close().timeout(
      _timeout,
      onTimeout: () {
        request.abort();
        throw TimeoutException('WebSocket handshake timed out');
      },
    );
    final expectedAccept = base64Encode(
      sha1
          .convert(ascii.encode('${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11'))
          .bytes,
    );
    if (response.statusCode != HttpStatus.switchingProtocols ||
        response.headers.value(HttpHeaders.upgradeHeader)?.toLowerCase() !=
            'websocket' ||
        response.headers.value('Sec-WebSocket-Accept') != expectedAccept) {
      await response.drain<void>().timeout(_timeout);
      throw const ImApiError('NETWORK');
    }
    final socket = await response.detachSocket();
    return WebSocket.fromUpgradedSocket(
      socket,
      serverSide: false,
      compression: CompressionOptions.compressionOff,
      maxPayloadLength: 262144,
    );
  }

  Future<void> markRead(Session session, String conversation, String seq) =>
      _request(
        'PUT',
        '/v1/conversations/${Uri.encodeComponent(conversation)}/read-cursor',
        session: session,
        body: {'read_through_seq': seq},
      );

  Future<void> requireMessageMode(String mode) async {
    if (signedDevices && (mode == 'CLOUD' || supportsMls && mode == 'MLS_1'))
      return;
    await requireFixtureServer();
  }

  Future<JsonObject> fixtureMessage(
    Session session,
    String conversation,
    String text, {
    List<String> attachmentIds = const [],
    String? clientMessageId,
    String encryptionMode = 'E2EE',
    String? replyTo,
    String? topicId,
  }) async {
    await requireMessageMode(encryptionMode);
    if (encryptionMode == 'MLS_1') {
      if (replyTo != null || topicId != null)
        throw const ImApiError('REQUEST_INVALID');
      // Local outbox only. _sendMls submits the authenticated ciphertext.
      return {
        'client_message_id': clientMessageId ?? fixtureUuid(),
        'conversation_id': conversation,
        'crypto_protocol': 'MLS_1',
        'local_text': text,
        if (attachmentIds.isNotEmpty) 'attachment_ids': attachmentIds,
      };
    }
    if (encryptionMode == 'CLOUD') {
      return {
        'client_message_id': clientMessageId ?? fixtureUuid(),
        'conversation_id': conversation,
        'encryption_mode': encryptionMode,
        'protocol_version': 1,
        'cloud_content': text,
        if (replyTo != null) 'reply_message_id': replyTo,
        if (topicId != null) 'topic_id': topicId,
        if (attachmentIds.isNotEmpty) 'attachment_ids': attachmentIds,
      };
    }
    final keys = await _request(
      'POST',
      '/v1/keys/bundles/claim',
      session: session,
      body: {'conversation_id': conversation, 'claim_id': fixtureUuid()},
    );
    final devices = keys['bundles'];
    if (devices is! List ||
        devices.isEmpty ||
        devices.any((item) => item is! JsonObject)) {
      throw const ImApiError('INVALID_RESPONSE');
    }
    final payload = base64Encode(utf8.encode(text));
    return {
      'client_message_id': clientMessageId ?? fixtureUuid(),
      'conversation_id': conversation,
      'encryption_mode': 'E2EE',
      'protocol_version': 1,
      'device_set_version': stringField(keys, 'device_set_version'),
      if (attachmentIds.isNotEmpty) 'attachment_ids': attachmentIds,
      'envelopes': [
        for (final device in devices.cast<JsonObject>())
          if (device['device_id'] != session.deviceId)
            {
              'recipient_device_id': stringField(device, 'device_id'),
              'ciphertext': payload,
            },
        {'recipient_device_id': session.deviceId, 'ciphertext': payload},
      ],
    };
  }

  static const _transferTimeout = Duration(minutes: 2);

  Future<HttpClientResponse> _transfer(
    String method,
    String link, {
    Uint8List? bytes,
    AttachmentProgress? onProgress,
    HttpClient? client,
    String? range,
  }) async {
    final url = Uri.tryParse(link);
    final operation = method == 'PUT' ? 'upload' : 'download';
    if (url == null ||
        !url.hasAuthority ||
        url.scheme != baseUri.scheme ||
        url.origin != baseUri.origin ||
        url.userInfo.isNotEmpty ||
        url.hasQuery ||
        url.hasFragment ||
        !url.path.startsWith('/v1/media/blob/$operation/')) {
      throw const ImApiError('INVALID_RESPONSE');
    }
    try {
      final request = await (client ?? _client)
          .openUrl(method, url)
          .timeout(_timeout);
      _pin(request, url);
      request.followRedirects = false;
      if (range != null) request.headers.set(HttpHeaders.rangeHeader, range);
      if (bytes != null) {
        request.headers.contentType = ContentType.binary;
        request.contentLength = bytes.length;
        Future<void> write() async {
          await request.addStream(() async* {
            for (var offset = 0; offset < bytes.length; offset += 65536) {
              final end = min(offset + 65536, bytes.length);
              yield Uint8List.sublistView(bytes, offset, end);
              onProgress?.call(end, bytes.length);
            }
          }());
        }

        await write().timeout(
          _transferTimeout,
          onTimeout: () {
            request.abort();
            throw const ImApiError('NETWORK');
          },
        );
      }
      return await request.close().timeout(
        _transferTimeout,
        onTimeout: () {
          request.abort();
          throw const ImApiError('NETWORK');
        },
      );
    } on IOException {
      throw const ImApiError('NETWORK');
    } on TimeoutException {
      throw const ImApiError('NETWORK');
    }
  }

  Future<JsonObject> prepareFixtureAttachment(
    Session session,
    String conversation,
    Uint8List plain,
    String filename, {
    AttachmentProgress? onProgress,
    Uint8List? poster,
    int? voiceDurationMs,
    String encryptionMode = 'E2EE',
    String? replyTo,
    String? topicId,
  }) async {
    final metadata = await uploadAttachment(
      session,
      conversation,
      plain,
      filename,
      onProgress: onProgress,
      poster: poster,
      voiceDurationMs: voiceDurationMs,
      encryptionMode: encryptionMode,
    );
    return fixtureMessage(
      session,
      conversation,
      attachmentMarker + jsonEncode(metadata),
      attachmentIds: [stringField(metadata, 'id')],
      encryptionMode: encryptionMode,
      replyTo: replyTo,
      topicId: topicId,
    );
  }

  Future<JsonObject> uploadAttachment(
    Session session,
    String conversation,
    Uint8List plain,
    String filename, {
    AttachmentProgress? onProgress,
    Uint8List? poster,
    int? voiceDurationMs,
    required String encryptionMode,
  }) async {
    await requireMessageMode(encryptionMode);
    if (plain.length > maxAttachmentSize)
      throw const ImApiError('PAYLOAD_TOO_LARGE');
    final attachment = await sealFixtureAttachment(
      plain,
      filename,
      poster: poster,
      voiceDurationMs: voiceDurationMs,
    );
    final upload = await _request(
      'POST',
      '/v1/media/uploads',
      session: session,
      body: {
        'conversation_id': conversation,
        'ciphertext_size': attachment.bytes.length,
        'ciphertext_sha256': sha256.convert(attachment.bytes).toString(),
      },
    );
    final response = await _transfer(
      'PUT',
      stringField(upload, 'upload_url'),
      bytes: attachment.bytes,
      onProgress: onProgress,
    );
    final version = response.headers.value('x-amz-version-id');
    await response.drain<void>().timeout(_timeout);
    if (response.statusCode != 200 || version == null) {
      throw ImApiError('ATTACHMENT_NOT_READY', status: response.statusCode);
    }
    final id = stringField(upload, 'attachment_id');
    await _request(
      'POST',
      '/v1/media/uploads/${Uri.encodeComponent(id)}/complete',
      session: session,
      body: {'object_version_id': version},
    );
    return {...attachment.metadata, 'id': id};
  }

  Future<JsonObject> forwardMedia(
    Session session, {
    required String sourceMessage,
    required String target,
    required String mode,
    required String requestId,
    required String content,
    required List<String> sourceIds,
  }) async {
    final pending = await pendingFixtureMessage(session, target);
    if (pending != null) {
      if (pending['client_message_id'] != requestId)
        throw const ImApiError('RETRY_PREVIOUS_MESSAGE');
      return sendFixture(session, pending);
    }
    final album = MediaAlbum.parse(content, sourceIds);
    final legacy = FixtureAttachment.fromPayload(content, sourceIds);
    if (album == null &&
        (sourceIds.length != 1 ||
            legacy == null ||
            !(legacy.isImage || legacy.isVideo))) {
      throw const ImApiError('ATTACHMENT_NOT_READY');
    }
    await requireMessageMode(mode);
    if (mode == 'MLS_1') await prepareMls(session, target);
    final clones = await _request(
      'POST',
      '/v1/messages/${Uri.encodeComponent(sourceMessage)}/forward-media',
      session: session,
      body: {'conversation_id': target, 'client_message_id': requestId},
    );
    final rows = clones['attachments'];
    if (rows is! List || rows.length != sourceIds.length)
      throw const ImApiError('INVALID_RESPONSE');
    final ids = <String, String>{};
    for (final row in rows) {
      if (row is! JsonObject) throw const ImApiError('INVALID_RESPONSE');
      ids[stringField(row, 'source_attachment_id')] = stringField(
        row,
        'attachment_id',
      );
    }
    if (!sourceIds.every(ids.containsKey) ||
        ids.values.toSet().length != sourceIds.length)
      throw const ImApiError('INVALID_RESPONSE');
    final marker = album == null ? attachmentMarker : albumMarker;
    final payload = jsonDecode(content.substring(marker.length)) as JsonObject;
    final entries = album == null
        ? [payload]
        : (payload['items'] as List).cast<JsonObject>();
    for (final item in entries) {
      item['id'] = ids[item['id']];
    }
    final draft = await fixtureMessage(
      session,
      target,
      marker + jsonEncode(payload),
      attachmentIds: entries.map((item) => stringField(item, 'id')).toList(),
      clientMessageId: requestId,
      encryptionMode: mode,
    );
    return sendFixture(session, draft);
  }

  Future<void> authorizeAttachmentPreview(
    Session session,
    FixtureAttachment attachment,
  ) async {
    await _attachmentTicket(session, attachment);
  }

  Future<void> removeCachedAttachment(
    Session session,
    FixtureAttachment attachment,
  ) async {
    final key = attachment.cacheKey;
    if (key == null || !hasCachedSession(session)) return;
    _cacheEpoch++;
    await _cacheAccess((cache) => cache.removeMedia(_cacheOwner(session), key));
  }

  Future<JsonObject> _attachmentTicket(
    Session session,
    FixtureAttachment attachment, {
    bool export = false,
  }) async {
    try {
      if (!signedDevices) await requireFixtureServer();
      return await _mediaTicket(session, attachment.id, export: export);
    } on ImApiError catch (error) {
      if (!export && (error.status == 403 || error.status == 404)) {
        await removeCachedAttachment(session, attachment);
      }
      rethrow;
    }
  }

  Future<JsonObject> _mediaTicket(
    Session session,
    String id, {
    bool export = false,
  }) async {
    final path = '/v1/media/attachments/${Uri.encodeComponent(id)}';
    if (!export) {
      try {
        return await _request('GET', '$path/preview', session: session);
      } on ImApiError catch (error) {
        if (error.code != 'ROUTE_NOT_FOUND' &&
            !(error.status == 501 && error.code == 'NOT_IMPLEMENTED'))
          rethrow;
      }
    }
    return _request('GET', '$path/download', session: session);
  }

  Future<Uint8List> downloadFixtureAttachment(
    Session session,
    FixtureAttachment attachment, {
    AttachmentProgress? onProgress,
    HttpClient? transport,
    bool export = false,
  }) async {
    final epoch = _cacheEpoch;
    final cacheKey = attachment.isImage || attachment.voiceDurationMs != null
        ? attachment.cacheKey
        : null;
    bool current() => epoch == _cacheEpoch && hasCachedSession(session);
    Future<Uint8List?> localCopy() async {
      if (cacheKey == null || !current()) return null;
      final bytes = await _cacheAccess(
        (cache) => cache.media(_cacheOwner(session), cacheKey),
      );
      if (bytes == null || !current()) return null;
      try {
        final plain = await attachment.open(bytes);
        return current() ? plain : null;
      } on Exception {
        return null;
      }
    }

    JsonObject data;
    try {
      data = await _attachmentTicket(session, attachment, export: export);
    } on ImApiError catch (error) {
      if (!export && error.code == 'NETWORK') {
        final local = await localCopy();
        if (local != null) return local;
      }
      rethrow;
    }
    final local = await localCopy();
    if (local != null) return local;
    final response = await _transfer(
      'GET',
      stringField(data, 'download_url'),
      client: transport,
    );
    final expected = attachment.ciphertextSize;
    if (response.statusCode != 200) {
      await response.drain<void>().timeout(_timeout);
      throw ImApiError('RESOURCE_NOT_FOUND', status: response.statusCode);
    }
    try {
      final buffer = BytesBuilder(copy: false);
      await for (final chunk in response.timeout(_timeout)) {
        if (buffer.length + chunk.length > expected)
          throw const FormatException();
        buffer.add(chunk);
        onProgress?.call(buffer.length, expected);
      }
      final encrypted = buffer.takeBytes();
      final plain = await attachment.open(encrypted);
      if (cacheKey != null && current()) {
        await _cacheAccess(
          (cache) => cache.saveMedia(
            _cacheOwner(session),
            cacheKey,
            encrypted,
            current,
          ),
        );
      }
      return plain;
    } on FormatException {
      throw const ImApiError('ATTACHMENT_NOT_READY');
    } on SecretBoxAuthenticationError {
      throw const ImApiError('ATTACHMENT_NOT_READY');
    } on IOException {
      throw const ImApiError('NETWORK');
    } on TimeoutException {
      throw const ImApiError('NETWORK');
    }
  }

  Future<FixtureVideoSource> openFixtureVideo(
    Session session,
    FixtureAttachment item,
  ) async {
    if (!item.chunkedVideo) throw const ImApiError('ATTACHMENT_NOT_READY');
    if (!signedDevices) await requireFixtureServer();
    final client = HttpClient()..autoUncompress = false;
    void close() => client.close(force: true);
    try {
      return await FixtureVideoSource.open(
        item,
        fixtureUuid(),
        (start, end) => _videoBytes(session, item, start, end, client),
        close,
        frameBytes: (start, end) =>
            _videoBytes(session, item, start, end, client, frameProbe: true),
      );
    } catch (_) {
      close();
      rethrow;
    }
  }

  Stream<List<int>> _videoBytes(
    Session session,
    FixtureAttachment item,
    int start,
    int end,
    HttpClient client, {
    bool frameProbe = false,
  }) async* {
    var index = start ~/ videoChunkSize;
    final last = end ~/ videoChunkSize;
    const stride = videoChunkSize + attachmentTagSize;
    final generation = _videoGeneration;
    String keyFor(int index) => '${session.deviceId}:${item.id}:$index';
    Uint8List part(Uint8List bytes, int index) => Uint8List.sublistView(
      bytes,
      max(0, start - index * videoChunkSize),
      min(bytes.length, end - index * videoChunkSize + 1),
    );
    void checkSession() {
      if (generation != _videoGeneration)
        throw const ImApiError('AUTH_REQUIRED');
    }

    final data = await _mediaTicket(session, item.id);
    for (; index <= last; index++) {
      checkSession();
      final key = keyFor(index);
      final cached = _videoChunks.remove(key);
      if (cached == null) break;
      _videoChunks[key] = cached;
      yield part(cached, index);
    }
    if (index > last) return;
    final from = index * stride;
    final to =
        min(item.size, (last + 1) * videoChunkSize) +
        (last + 1) * attachmentTagSize -
        1;
    final response = await _transfer(
      'GET',
      stringField(data, 'download_url'),
      client: client,
      range: 'bytes=$from-$to',
    );
    final range = response.headers.value(HttpHeaders.contentRangeHeader);
    final total = item.ciphertextSize;
    final full =
        response.statusCode == HttpStatus.ok &&
        range == null &&
        response.contentLength == total;
    if (frameProbe && full && (from != 0 || to + 1 != total)) {
      // A legacy blob server may ignore Range. Do not scan a full object for
      // a cover. The ordinary player's existing streaming fallback still works.
      await response.listen(null).cancel();
      throw const ImApiError('ATTACHMENT_NOT_READY');
    }
    if (!full &&
        !(response.statusCode == HttpStatus.partialContent &&
            response.contentLength == to - from + 1 &&
            range == 'bytes $from-$to/$total')) {
      await response.listen(null).cancel();
      throw const ImApiError('ATTACHMENT_NOT_READY');
    }
    var skip = full ? from : 0;
    var filled = 0;
    Uint8List? frame;
    await for (final data in response.timeout(_timeout)) {
      var offset = min(skip, data.length);
      skip -= offset;
      while (offset < data.length) {
        checkSession();
        final plainStart = index * videoChunkSize;
        frame ??= Uint8List(
          min(videoChunkSize, item.size - plainStart) + attachmentTagSize,
        );
        final count = min(frame.length - filled, data.length - offset);
        frame.setRange(filled, filled + count, data, offset);
        filled += count;
        offset += count;
        if (filled != frame.length) continue;
        final verified = await item.openVideoChunk(frame, index);
        checkSession();
        _videoChunks[keyFor(index)] = verified;
        if (_videoChunks.length > 32)
          _videoChunks.remove(_videoChunks.keys.first);
        yield part(verified, index);
        index++;
        if (index > last) return;
        filled = 0;
        frame = null;
      }
    }
    throw const ImApiError('ATTACHMENT_NOT_READY');
  }

  Future<JsonObject> sendFixture(
    Session session,
    JsonObject body, {
    String? scope,
  }) async {
    final conversation = stringField(body, 'conversation_id');
    final key = _outboxKey(session, conversation, scope);
    if (!_submittingDrafts.add(key)) {
      throw const ImApiError('RETRY_PREVIOUS_MESSAGE');
    }
    try {
      return await _submitFixtureDraft(session, body, key);
    } finally {
      _submittingDrafts.remove(key);
    }
  }

  Future<JsonObject> _submitFixtureDraft(
    Session session,
    JsonObject body,
    String key,
  ) async {
    final mls = supportsMls && body['crypto_protocol'] == 'MLS_1';
    if (signedDevices && !mls && body['encryption_mode'] != 'CLOUD')
      throw const ImApiError('FIXTURE_REQUIRED');
    final encoded = jsonEncode(body);
    final existing = await _readLocal('outbox', key);
    if (existing != null && existing != encoded) {
      throw const ImApiError('RETRY_PREVIOUS_MESSAGE');
    }
    if (existing == null) await _writeLocal('outbox', key, encoded);
    if (!signedDevices) await requireFixtureServer();
    JsonObject ack;
    try {
      ack = mls
          ? await _sendMls(session, body)
          : await _request(
              'POST',
              '/v1/messages',
              session: session,
              body: body,
            );
    } on ImApiError catch (error) {
      if (error.status != null &&
          error.status! >= 400 &&
          error.status! < 500 &&
          error.status != 401 &&
          error.status != 429 &&
          error.code != 'DEVICE_REVOKED') {
        await _writeLocal('outbox', key, null);
      }
      rethrow;
    }
    try {
      await _writeLocal('outbox', key, null);
    } on ImApiError {
      // A retained request can be replayed with its existing identifier.
    }
    return ack;
  }

  Future<JsonObject?> pendingFixtureMessage(
    Session session,
    String conversation, {
    String? scope,
  }) async {
    final encoded = await _readLocal(
      'outbox',
      _outboxKey(session, conversation, scope),
    );
    if (encoded == null) return null;
    try {
      final draft = jsonDecode(encoded);
      if (draft is JsonObject && draft['conversation_id'] == conversation)
        return draft;
    } on FormatException {
      throw const ImApiError('LOCAL_STATE_UNAVAILABLE');
    }
    throw const ImApiError('LOCAL_STATE_UNAVAILABLE');
  }

  String _outboxKey(Session session, String conversation, String? scope) =>
      '${session.deviceId}|$conversation${scope == null ? '' : '|$scope'}';

  String fixtureDraftText(JsonObject draft) {
    if (draft['crypto_protocol'] == 'MLS_1')
      return stringField(draft, 'local_text');
    if (draft['cloud_content'] case final String content) return content;
    final envelope = (draft['envelopes'] as List).first as JsonObject;
    return utf8.decode(base64Decode(stringField(envelope, 'ciphertext')));
  }

  Future<JsonObject?> loadSyncCheckpoint(Session session) async {
    if (_cache != null)
      return _cacheAccess((cache) => cache.checkpoint(_cacheOwner(session)));
    try {
      final encoded = await _readLocal('sync', session.deviceId);
      final value = encoded == null ? null : jsonDecode(encoded);
      return value is JsonObject ? value : null;
    } on Exception {
      return null;
    }
  }

  Future<void> saveSyncCheckpoint(
    Session session,
    String cursor,
    List<JsonObject> events,
    Set<String> deliveries,
  ) async {
    if (_cache != null) {
      if (!hasCachedSession(session)) return;
      if (events.isNotEmpty) _cacheEpoch++;
      await _cacheAccess(
        (cache) => cache.sync(
          _cacheOwner(session),
          cursor,
          events,
          deliveries,
          current: () => hasCachedSession(session),
        ),
      );
      return;
    }
    await _writeLocal(
      'sync',
      session.deviceId,
      jsonEncode({
        'cursor': cursor,
        'items': events,
        'deliveries': deliveries.toList(),
      }),
    );
  }

  Future<void> saveCacheSnapshot(
    Session session,
    String cursor,
    List<JsonObject> conversations,
    Set<String> deliveries,
  ) async {
    if (_cache == null)
      return saveSyncCheckpoint(session, cursor, const [], deliveries);
    if (!hasCachedSession(session)) return;
    _cacheEpoch++;
    await _cacheAccess(
      (cache) => cache.sync(
        _cacheOwner(session),
        cursor,
        const [],
        deliveries,
        snapshot: conversations,
        current: () => hasCachedSession(session),
      ),
    );
  }

  Future<File?> _localFile(String type, String key) async {
    if (!allowFixture || localState == null) return null;
    try {
      final directory = await localState!();
      final hash = sha256.convert(utf8.encode('$storageScope|$type|$key'));
      return File('${directory.path}${Platform.pathSeparator}blackhole-$hash');
    } on Exception {
      throw const ImApiError('LOCAL_STATE_UNAVAILABLE');
    }
  }

  Future<String?> _readLocal(String type, String key) async {
    if (signedDevices) return deviceStorage.read(key: _secureKey(type, key));
    final file = await _localFile(type, key);
    try {
      if (file == null || !await file.exists()) return null;
      return await file.readAsString();
    } on FileSystemException {
      throw const ImApiError('LOCAL_STATE_UNAVAILABLE');
    }
  }

  Future<void> _writeLocal(String type, String key, String? value) async {
    if (signedDevices) {
      final name = _secureKey(type, key);
      if (value == null) {
        await deviceStorage.delete(key: name);
      } else {
        await deviceStorage.write(key: name, value: value);
      }
      return;
    }
    final file = await _localFile(type, key);
    if (file == null) return;
    try {
      if (value == null) {
        if (await file.exists()) await file.delete();
      } else {
        final temporary = File('${file.path}.${fixtureUuid()}.tmp');
        try {
          await temporary.writeAsString(value, flush: true);
          await temporary.rename(file.path);
        } finally {
          if (await temporary.exists()) await temporary.delete();
        }
      }
    } on FileSystemException {
      throw const ImApiError('LOCAL_STATE_UNAVAILABLE');
    }
  }

  static Map<String, String> _page(String? token) => {
    if (token != null) 'page_token': token,
  };
}

String fixtureUuid() {
  final random = Random.secure();
  final values = List.generate(16, (_) => random.nextInt(256));
  values[6] = (values[6] & 0x0f) | 0x40;
  values[8] = (values[8] & 0x3f) | 0x80;
  final hex = values.map((v) => v.toRadixString(16).padLeft(2, '0')).join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}
