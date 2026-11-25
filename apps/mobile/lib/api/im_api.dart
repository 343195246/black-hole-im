import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:cryptography/cryptography.dart'
    show SecretBoxAuthenticationError;

import 'fixture_attachment.dart';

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
  const Session(this.accessToken, this.deviceId, this.status);

  factory Session.fromJson(JsonObject value) => Session(
    stringField(value, 'access_token'),
    stringField(value, 'device_id'),
    DeviceStatus.fromJson(value['device_status']),
  );

  final String accessToken;
  final String deviceId;
  final DeviceStatus status;

  Session withStatus(DeviceStatus status) =>
      Session(accessToken, deviceId, status);
}

class ImApiError implements Exception {
  const ImApiError(this.code, {this.status, this.retryAfter});

  final String code;
  final int? status;
  final int? retryAfter;

  String get message => switch (code) {
    'DEVICE_REVOKED' => '此设备已撤销，请重新登录。',
    'DEVICE_NOT_VERIFIED' => '设备尚未获授权。',
    'AUTH_REQUIRED' || 'INVALID_CREDENTIALS' => '请检查账号与密码，或重新登录。',
    'TOKEN_EXPIRED' => '登录已过期，请重新登录。',
    'VERIFICATION_INVALID' => '验证码有误或已过期，请重新获取。',
    'RATE_LIMITED' => '操作太频繁，请稍后重试。',
    'REGISTRATION_UNAVAILABLE' => '此手机号或用户名暂时无法注册。',
    'CONTACT_REQUIRED' => '请先添加对方为联系人。',
    'REQUEST_INVALID' => '请求字段有误，请检查后重试。',
    'PAYLOAD_TOO_LARGE' => '图片或文件不能超过 100 MB。',
    'ATTACHMENT_NOT_READY' => '附件校验失败或已不可用。',
    'RESOURCE_NOT_FOUND' => '附件或资源已不可用。',
    'STATE_CONFLICT' => '当前记录状态已变更，请刷新后重试。',
    'FIXTURE_REQUIRED' => '此操作需要服务端开启联调模式。',
    'NETWORK' => '无法连接服务，请检查网络后重试。',
    'CONFIGURATION' => '请配置 HTTPS 服务地址或本地调试地址。',
    _ when status == 401 || status == 403 => '当前会话无法访问，请重新登录。',
    _ => '请求未完成，请稍后重试。',
  };
}

class ImApi {
  static final _phoneNumber = RegExp(r'^\+[1-9][0-9]{1,14}$');
  ImApi({required this.baseUri, required this.allowFixture, HttpClient? client})
    : _client = client ?? HttpClient() {
    if (baseUri.host.isEmpty ||
        baseUri.userInfo.isNotEmpty ||
        baseUri.hasQuery ||
        baseUri.hasFragment ||
        (baseUri.path.isNotEmpty && baseUri.path != '/') ||
        (baseUri.scheme != 'https' &&
            !(allowFixture &&
                baseUri.scheme == 'http' &&
                _localDevHosts.contains(baseUri.host)))) {
      throw const ImApiError('CONFIGURATION');
    }
    _client.connectionTimeout = const Duration(seconds: 8);
  }

  static const _localDevHosts = {'localhost', '127.0.0.1', '::1', '10.0.2.2'};
  static const _timeout = Duration(seconds: 12);
  final Uri baseUri;
  final bool allowFixture;
  final HttpClient _client;
  final _fixtureDevices = <String, String>{};

  void close() => _client.close(force: true);

  Future<JsonObject> _request(
    String method,
    String path, {
    Map<String, String>? query,
    JsonObject? body,
    Session? session,
  }) async {
    try {
      final uri = baseUri.replace(path: path, queryParameters: query);
      final request = await _client.openUrl(method, uri).timeout(_timeout);
      request.followRedirects = false;
      request.headers.set(HttpHeaders.acceptHeader, 'application/json');
      if (session != null) {
        request.headers.set(
          HttpHeaders.authorizationHeader,
          'Bearer ${session.accessToken}',
        );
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
        throw ImApiError(
          error is JsonObject && error['code'] is String
              ? error['code'] as String
              : 'REQUEST_FAILED',
          status: response.statusCode,
          retryAfter: response.statusCode == HttpStatus.tooManyRequests
              ? int.tryParse(
                  response.headers.value(HttpHeaders.retryAfterHeader) ?? '',
                )
              : null,
        );
      }
      final data = decoded['data'];
      if (data is! JsonObject) throw const ImApiError('INVALID_RESPONSE');
      return data;
    } on TimeoutException {
      throw const ImApiError('NETWORK');
    } on IOException {
      throw const ImApiError('NETWORK');
    } on FormatException {
      throw const ImApiError('INVALID_RESPONSE');
    }
  }

  Future<({String id, int resendAfter})> requestSms(String phone) async {
    final data = await _request(
      'POST',
      '/v1/auth/sms-verifications',
      body: {'phone_number': phone},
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
    final device = _fixtureDevices[phone];
    final body = <String, dynamic>{
      'username_or_phone': phone,
      'password': password,
      'device_name': Platform.isIOS ? 'Black Hole iOS' : 'Black Hole Android',
    };
    if (allowFixture && device != null) {
      await requireFixtureServer();
      body['device_id'] = device;
      body['device_proof'] = await _fixtureProof('LOGIN', device);
    }
    try {
      final session = Session.fromJson(
        await _request('POST', '/v1/auth/login', body: body),
      );
      if (allowFixture) _fixtureDevices[phone] = session.deviceId;
      return session;
    } on ImApiError catch (error) {
      if (error.code == 'DEVICE_REVOKED') _fixtureDevices.remove(phone);
      rethrow;
    }
  }

  Future<void> logout(Session session) =>
      _request('POST', '/v1/auth/logout', session: session);

  String _devicePath(Session session) =>
      '/v1/devices/${session.deviceId}/verification';

  Future<JsonObject> verification(Session session) async =>
      _request('GET', _devicePath(session), session: session);

  Future<JsonObject> requireFixtureServer() async {
    if (!allowFixture) throw const ImApiError('FIXTURE_REQUIRED');
    final health = await _request('GET', '/healthz');
    if (health['fixture_mode'] != true)
      throw const ImApiError('FIXTURE_REQUIRED');
    return health;
  }

  Future<JsonObject> activateFixtureDevice(Session session) async {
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
    String verificationId,
  ) async {
    await requireFixtureServer();
    final proof = await _fixtureProof('APPROVE_DEVICE', device);
    await _request(
      'POST',
      '/v1/devices/${Uri.encodeComponent(device)}/verify',
      session: session,
      body: {'verification_id': verificationId, 'approval_proof': proof},
    );
  }

  Future<JsonObject> _fixtureProof(String purpose, String deviceId) async {
    final challenge = await _request(
      'POST',
      '/v1/auth/device-challenges',
      body: {'purpose': purpose, 'device_id': deviceId},
    );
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

  Future<JsonObject> conversations(Session session, {String? page}) => _request(
    'GET',
    '/v1/conversations',
    session: session,
    query: _page(page),
  );

  Future<JsonObject> contacts(Session session, {String? page}) =>
      _request('GET', '/v1/contacts', session: session, query: _page(page));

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

  Future<JsonObject> requests(Session session, {String? page}) => _request(
    'GET',
    '/v1/friend-requests',
    session: session,
    query: {'direction': 'INBOUND', 'state': 'PENDING', ..._page(page)},
  );

  Future<void> decideRequest(Session session, String id, bool accept) =>
      _request(
        'POST',
        '/v1/friend-requests/${Uri.encodeComponent(id)}/decision',
        session: session,
        body: {'decision': accept ? 'ACCEPT' : 'REJECT'},
      );

  Future<String> openDirect(Session session, String peer) async => stringField(
    await _request(
      'POST',
      '/v1/conversations',
      session: session,
      body: {'type': 'DIRECT', 'peer_user_id': peer},
    ),
    'conversation_id',
  );

  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
  }) => _request(
    'GET',
    '/v1/conversations/${Uri.encodeComponent(conversation)}/messages',
    session: session,
    query: {'limit': '50', if (before != null) 'before_seq': before},
  );

  Future<void> markRead(Session session, String conversation, String seq) =>
      _request(
        'PUT',
        '/v1/conversations/${Uri.encodeComponent(conversation)}/read-cursor',
        session: session,
        body: {'read_through_seq': seq},
      );

  Future<JsonObject> fixtureMessage(
    Session session,
    String conversation,
    String text, {
    String? attachmentId,
  }) async {
    await requireFixtureServer();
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
      'client_message_id': fixtureUuid(),
      'conversation_id': conversation,
      'encryption_mode': 'E2EE',
      'protocol_version': 1,
      'device_set_version': stringField(keys, 'device_set_version'),
      if (attachmentId != null) 'attachment_ids': [attachmentId],
      'envelopes': [
        for (final device in devices.cast<JsonObject>())
          if (device['device_id'] != session.deviceId)
            {
              'recipient_device_id': stringField(device, 'device_id'),
              'ciphertext': payload,
            },
        if (attachmentId != null)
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
      final request = await _client.openUrl(method, url).timeout(_timeout);
      request.followRedirects = false;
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
  }) async {
    await requireFixtureServer();
    if (plain.length > maxAttachmentSize)
      throw const ImApiError('PAYLOAD_TOO_LARGE');
    final attachment = await sealFixtureAttachment(
      plain,
      filename,
      poster: poster,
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
    final payload =
        attachmentMarker + jsonEncode({...attachment.metadata, 'id': id});
    return fixtureMessage(session, conversation, payload, attachmentId: id);
  }

  Future<Uint8List> downloadFixtureAttachment(
    Session session,
    FixtureAttachment attachment, {
    AttachmentProgress? onProgress,
  }) async {
    await requireFixtureServer();
    final data = await _request(
      'GET',
      '/v1/media/attachments/${Uri.encodeComponent(attachment.id)}/download',
      session: session,
    );
    final response = await _transfer('GET', stringField(data, 'download_url'));
    final expected = attachment.size + 16;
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
      return await attachment.open(buffer.takeBytes());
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

  Future<JsonObject> sendFixture(Session session, JsonObject body) async {
    await requireFixtureServer();
    return _request('POST', '/v1/messages', session: session, body: body);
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
