import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:black_hole_im/api/fixture_attachment.dart';

import 'package:black_hole_im/main.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const firstId = '12345678-1234-1234-1234-123456789abc';
const secondId = '22345678-1234-1234-1234-123456789abc';

class _DiscoveryHttp extends HttpOverrides {
  final headers = <(int, String?)>[];
  String secondIdValue = secondId;
  String? requiredKey;
  final sentKeys = <String?>[];
  final urls = <Uri>[];
  Uint8List? blob;
  JsonObject Function(Uri url, JsonObject body)? handle;
  HttpClientResponse? Function(Uri url)? intercept;
  @override
  HttpClient createHttpClient(SecurityContext? context) => _Client(this);
}

class _Client implements HttpClient {
  _Client(this.owner);
  final _DiscoveryHttp owner;
  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) async =>
      _Request(owner, url);
  @override
  void close({bool force = false}) {}
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

class _Headers implements HttpHeaders {
  final values = <String, Object>{};
  @override
  void set(String name, Object value, {bool preserveHeaderCase = false}) {
    values[name.toLowerCase()] = value;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => null;
  @override
  String? value(String name) => values[name.toLowerCase()] as String?;
}

class _Request implements HttpClientRequest {
  _Request(this.owner, this.url);
  final Uri url;
  final _DiscoveryHttp owner;
  @override
  final _Headers headers = _Headers();
  final _buffer = StringBuffer();
  @override
  void write(Object? obj) => _buffer.write(obj);
  @override
  Future<HttpClientResponse> close() async {
    owner.headers.add((url.port, headers.values['x-im-instance'] as String?));
    final access = headers.value('X-IM-Access-Key');
    owner.sentKeys.add(access);
    owner.urls.add(url);
    if (owner.intercept?.call(url) case final response?) return response;
    if (url.path.startsWith('/v1/media/blob/') && owner.blob != null)
      return _Response.binary(owner.blob!);
    if (owner.requiredKey != null && access != owner.requiredKey)
      return _Response(
        jsonEncode({
          'error': {'code': 'INSTANCE_KEY_REQUIRED'},
        }),
        401,
        owner.secondIdValue,
      );
    if (owner.handle case final respond?) {
      final body = _buffer.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(_buffer.toString()) as JsonObject;
      return _Response(jsonEncode({'data': respond(url, body)}));
    }
    final first = url.port == 9011;
    return _Response(
      jsonEncode({
        'data': {
          'instance_id': first ? firstId : owner.secondIdValue,
          'name': first ? '社区 A' : '社区 B',
          'access_mode': 'PUBLIC',
          if (owner.requiredKey != null) 'device_proof': 'ED25519_V1',
        },
      }),
    );
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

class _Response extends Stream<List<int>> implements HttpClientResponse {
  _Response(String json, [this.statusCode = 200, String? id])
    : bytes = utf8.encode(json) {
    if (id != null) headers.set('X-IM-Instance', id);
  }
  _Response.binary(this.bytes) : statusCode = 200;
  final List<int> bytes;
  @override
  final int statusCode;
  @override
  final _Headers headers = _Headers();
  @override
  StreamSubscription<List<int>> listen(
    void Function(List<int>)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) => Stream.value(bytes).listen(
    onData,
    onError: onError,
    onDone: onDone,
    cancelOnError: cancelOnError,
  );
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

void main() {
  testWidgets(
    'forward keeps the caption and key of each item when clone mappings arrive in a different order',
    (tester) async {
      FlutterSecureStorage.setMockInitialValues({});
      final http = _DiscoveryHttp();
      final api = ImApi(
        baseUri: Uri.parse('https://example.test'),
        allowFixture: false,
        signedDevices: true,
        supportsMls: true,
        instanceId: firstId,
        client: _Client(http),
      );
      addTearDown(api.close);
      final key = base64Encode(Uint8List(32)),
          nonce = base64Encode(Uint8List(12));
      final items = [
        {'id': 'z', 'name': 'z.jpg', 'size': 1, 'key': key, 'nonce': nonce},
        {'id': 'a', 'name': 'a.mp4', 'size': 1, 'key': key, 'nonce': nonce},
      ];
      final text = albumMarker + jsonEncode({'caption': '说明', 'items': items});
      final observed = <JsonObject>[];
      http.handle = (url, body) {
        observed.add(body);
        if (url.path.endsWith('/forward-media'))
          return {
            'attachments': [
              {'source_attachment_id': 'a', 'attachment_id': 'clone-A'},
              {'source_attachment_id': 'z', 'attachment_id': 'clone-Z'},
            ],
          };
        return {'message_id': 'target-message'};
      };
      const session = Session('token', 'device', DeviceStatus.active);
      await api.forwardMedia(
        session,
        sourceMessage: 'source',
        target: 'dest',
        mode: 'CLOUD',
        requestId: 'stable',
        content: text,
        sourceIds: ['a', 'z'],
      );
      expect(observed, hasLength(2));
      expect(observed.first, {
        'client_message_id': 'stable',
        'conversation_id': 'dest',
      });
      expect(observed.last['client_message_id'], 'stable');
      final album = MediaAlbum.parse(
        observed.last['cloud_content'],
        observed.last['attachment_ids'],
      )!;
      expect(album.items.map((i) => i.id), ['clone-Z', 'clone-A']);
      expect(album.items.map((i) => i.name), ['z.jpg', 'a.mp4']);
      expect(album.caption, '说明');
      final mls = await api.fixtureMessage(
        session,
        'dest',
        text,
        encryptionMode: 'MLS_1',
        attachmentIds: ['z', 'a'],
      );
      expect(mls['local_text'], text);
      expect(mls['attachment_ids'], ['z', 'a']);
      expect(mls.containsKey('cloud_content'), isFalse);
    },
  );
  test(
    'a denied thumbnail ticket also revokes its encrypted offline copy',
    () async {
      FlutterSecureStorage.setMockInitialValues({});
      sqfliteFfiInit();
      databaseFactory = databaseFactoryFfi;
      final directory = await Directory.systemTemp.createTemp(
        'blackhole-thumb-cache-',
      );
      final http = _DiscoveryHttp();
      final api = ImApi(
        baseUri: Uri.parse('https://example.test'),
        allowFixture: false,
        signedDevices: true,
        instanceId: firstId,
        client: _Client(http),
        enableOfflineCache: true,
        localState: () async => directory,
      );
      addTearDown(() async {
        api.close();
        await databaseFactory.deleteDatabase(
          '${directory.path}/cloud-cache.sqlite',
        );
        await directory.delete(recursive: true);
      });
      const session = Session('token', 'device', DeviceStatus.active);
      await api.rememberSession(session);
      final plain = Uint8List.fromList([1, 2, 3, 4]);
      final sealed = await sealFixtureAttachment(plain, 'photo.jpg');
      final item = FixtureAttachment.fromMetadata({
        ...sealed.metadata,
        'id': 'photo',
      }, cloudMessage: 'group|message')!;
      http.blob = sealed.bytes;
      http.handle = (url, body) => {
        'download_url': 'https://example.test/v1/media/blob/download/test',
      };
      expect(await api.downloadFixtureAttachment(session, item), plain);
      HttpClientResponse? offline(Uri url) =>
          throw const SocketException('offline');
      http.intercept = offline;
      expect(await api.downloadFixtureAttachment(session, item), plain);
      http.intercept = (url) =>
          _Response('{"error":{"code":"FORBIDDEN"}}', 403);
      await expectLater(
        api.authorizeAttachmentPreview(session, item),
        throwsA(isA<ImApiError>().having((e) => e.status, 'status', 403)),
      );
      http.intercept = offline;
      await expectLater(
        api.downloadFixtureAttachment(session, item),
        throwsA(isA<ImApiError>().having((e) => e.code, 'code', 'NETWORK')),
      );
    },
  );

  test('private media requests use the bound origin and reject foreign download links before connecting', () async {
    final http = _DiscoveryHttp();
    final key = 'K' * 43;
    final api = ImApi(
      baseUri: Uri.parse('https://example.test'),
      allowFixture: false,
      signedDevices: true,
      instanceId: firstId,
      accessKey: key,
      client: _Client(http),
    );
    addTearDown(api.close);
    final contents = Uint8List.fromList([4, 5, 6]);
    final sealed = await sealFixtureAttachment(contents, 'test.bin');
    final descriptor = FixtureAttachment.fromPayload(
      attachmentMarker + jsonEncode({...sealed.metadata, 'id': 'blob'}),
      ['blob'],
    )!;
    var link = 'https://example.test/v1/media/blob/download/test';
    http.blob = sealed.bytes;
    http.handle = (url, body) => {'download_url': link};
    const session = Session('t', 'd', DeviceStatus.active);
    expect(await api.downloadFixtureAttachment(session, descriptor), contents);
    expect(http.sentKeys, [key, key]);
    expect(http.urls.first.path, endsWith('/preview'));
    http.urls.clear();
    expect(
      await api.downloadFixtureAttachment(session, descriptor, export: true),
      contents,
    );
    expect(http.urls.first.path, endsWith('/download'));
    http.urls.clear();
    http.intercept = (url) => url.path.endsWith('/preview')
        ? _Response(
            jsonEncode({
              'error': 'Not Found',
              'message': 'Cannot GET ${url.path}',
            }),
            404,
          )
        : null;
    expect(await api.downloadFixtureAttachment(session, descriptor), contents);
    expect(http.urls.map((u) => u.path), [
      '/v1/media/attachments/blob/preview',
      '/v1/media/attachments/blob/download',
      '/v1/media/blob/download/test',
    ]);
    http.urls.clear();
    http.intercept = (url) => _Response(
      jsonEncode({
        'error': {'code': 'FORBIDDEN'},
      }),
      403,
    );
    await expectLater(
      api.downloadFixtureAttachment(session, descriptor),
      throwsA(isA<ImApiError>()),
    );
    expect(http.urls.single.path, endsWith('/preview'));
    http.intercept = null;
    http.urls.clear();
    link = 'https://other.test/v1/media/blob/download/test';
    await expectLater(
      api.downloadFixtureAttachment(session, descriptor),
      throwsA(
        isA<ImApiError>().having((e) => e.code, 'code', 'INVALID_RESPONSE'),
      ),
    );
    expect(http.urls.single.host, 'example.test');
  });

  testWidgets(
    'private instance key follows a verified challenge and stays on its stored identity',
    (tester) async {
      FlutterSecureStorage.setMockInitialValues({});
      final prior = HttpOverrides.current;
      final api = _DiscoveryHttp()..requiredKey = 'K' * 43;
      HttpOverrides.global = api;
      addTearDown(() => HttpOverrides.global = prior);
      const app = BlackHoleApp();
      await tester.pumpWidget(app);
      await tester.pumpAndSettle();
      await tester.enterText(
        find.widgetWithText(TextField, '服务器地址'),
        'https://community.test:9012',
      );
      await tester.tap(find.text('查找服务器'));
      await tester.pumpAndSettle();
      expect(api.sentKeys, [null]);
      await tester.enterText(
        find.widgetWithText(TextField, '服务器访问密钥'),
        api.requiredKey!,
      );
      await tester.tap(find.text('查找服务器'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('连接服务器'));
      await tester.pumpAndSettle();
      expect(api.sentKeys, [
        null,
        null,
        api.requiredKey,
        null,
        api.requiredKey,
      ]);
      await tester.pumpWidget(const SizedBox.shrink());
      api.sentKeys.clear();
      api.secondIdValue = firstId;
      await tester.pumpWidget(app);
      await tester.pumpAndSettle();
      expect(api.sentKeys, [null]);
      expect(find.text('此地址的服务器身份已更改，连接已停止。'), findsOneWidget);
    },
  );
  test(
    'scoped room links reject other servers before disclosing the invite',
    () {
      ImApi hosted(String id) => ImApi(
        baseUri: Uri.parse('https://example.test'),
        allowFixture: false,
        signedDevices: true,
        instanceId: id,
      );
      final origin = hosted(firstId), other = hosted(secondId);
      addTearDown(origin.close);
      addTearDown(other.close);
      const token = '12345678901234567890123456789012';
      final link = origin.roomInviteLink(token);
      expect(origin.roomInviteToken(link), token);
      expect(
        () => other.roomInviteToken(link),
        throwsA(
          isA<ImApiError>().having(
            (e) => e.code,
            'code',
            'INVITE_WRONG_SERVER',
          ),
        ),
      );
      expect(other.roomInviteToken('blackhole://invite/$token'), token);
      expect(other.roomInviteToken(token), token);
    },
  );

  test(
    'MLS drafts stay local and signed device IDs are scoped to their instance',
    () async {
      FlutterSecureStorage.setMockInitialValues({});
      final http = _DiscoveryHttp();
      final requests = <(String, JsonObject)>[];
      http.handle = (url, body) {
        final path = url.path;
        requests.add((path, body));
        if (path == '/v1/auth/login')
          return {
            'access_token': 'token',
            'refresh_token': 'refresh',
            'device_id': 'phone1',
            'device_status': 'PENDING_VERIFICATION',
          };
        if (path == '/v1/auth/device-challenges')
          return {
            'app_id': 'app',
            'challenge_id': 'challenge',
            'nonce': base64Encode(
              ascii.encode('nonce_0123456789abcdef0123456789abcdef'),
            ),
          };
        if (path == '/v1/devices/phone1/verification')
          return {'status': 'ACTIVE', 'verification_id': 'v1'};
        throw StateError('Unexpected request: $path');
      };
      ImApi client(String instance) => ImApi(
        baseUri: Uri.parse('https://chat.test'),
        allowFixture: false,
        signedDevices: true,
        supportsMls: true,
        instanceId: instance,
        client: _Client(http),
      );
      final a = client(firstId), b = client(secondId);
      addTearDown(a.close);
      addTearDown(b.close);
      const phone = '+15551234567';
      final session = await a.login(phone, 'fixture-secret');
      await a.activateFixtureDevice(session);
      final verification = requests.last.$2;
      expect(base64Decode(verification['public_identity']), hasLength(37));
      expect(
        base64Decode(verification['device_proof']['payload']),
        hasLength(102),
      );
      await a.login(phone, 'fixture-secret');
      expect(requests.last.$2['device_id'], 'phone1');
      await b.login(phone, 'fixture-secret');
      expect(requests.last.$2.containsKey('device_id'), isFalse);
      expect(http.headers.last.$2, secondId);
      final before = requests.length;
      final draft = await a.fixtureMessage(
        session,
        'conv',
        'private message',
        encryptionMode: 'MLS_1',
      );
      expect(draft['crypto_protocol'], 'MLS_1');
      expect(draft.containsKey('envelopes'), isFalse);
      expect(requests.length, before);
      await expectLater(
        a.fixtureMessage(
          session,
          'conv',
          'private message',
          encryptionMode: 'E2EE',
        ),
        throwsA(isA<ImApiError>()),
      );
      expect(requests.length, before);
      expect(
        (await a.verification(session))['fingerprint'],
        await a.deviceFingerprint(session.deviceId),
      );
      http.handle = (_, __) => {
        'status': 'PENDING_VERIFICATION',
        'verification_id': 'v1',
        'fingerprint': 'unexpected',
      };
      await expectLater(
        a.verification(session),
        throwsA(
          isA<ImApiError>().having(
            (e) => e.code,
            'code',
            'VERIFICATION_INVALID',
          ),
        ),
      );
    },
  );

  testWidgets(
    'server picker persists connections, scopes registration and blocks a replaced instance',
    (tester) async {
      FlutterSecureStorage.setMockInitialValues({});
      final previous = HttpOverrides.current;
      final http = _DiscoveryHttp();
      HttpOverrides.global = http;
      addTearDown(() => HttpOverrides.global = previous);
      const app = BlackHoleApp(
        initialServer: 'http://127.0.0.1:9011',
        allowLocalFixtures: true,
      );
      await tester.pumpWidget(app);
      await tester.pumpAndSettle();
      await tester.tap(find.text('社区 A'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.widgetWithText(TextField, '服务器地址'),
        'http://127.0.0.1:9012',
      );
      await tester.tap(find.text('查找服务器'));
      await tester.pumpAndSettle();
      expect(find.text('社区 B'), findsOneWidget);
      await tester.tap(find.text('连接服务器'));
      await tester.pumpAndSettle();
      expect(find.text('社区 B'), findsOneWidget);
      await tester.tap(find.text('没有账号？手机号注册'));
      await tester.pumpAndSettle();
      expect(http.headers, contains((9012, secondId)));
      await tester.tap(find.text('社区 B'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('社区 A'));
      await tester.pumpAndSettle();
      expect(find.text('登录'), findsWidgets);
      await tester.tap(find.text('社区 A'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('社区 B'));
      await tester.pumpAndSettle();
      expect(find.text('注册账号'), findsWidgets);
      await tester.pumpWidget(const SizedBox.shrink());
      http.secondIdValue = '32345678-1234-1234-1234-123456789abc';
      await tester.pumpWidget(app);
      await tester.pumpAndSettle();
      expect(find.text('此地址的服务器身份已更改，连接已停止。'), findsOneWidget);
      await tester.tap(find.widgetWithText(TextButton, '社区 B'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('社区 A'));
      await tester.pumpAndSettle();
      expect(find.text('登录'), findsWidgets);
    },
  );
}
