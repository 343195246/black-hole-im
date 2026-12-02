import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:black_hole_im/main.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

const firstId = '12345678-1234-1234-1234-123456789abc';
const secondId = '22345678-1234-1234-1234-123456789abc';

class _DiscoveryHttp extends HttpOverrides {
  final headers = <(int, String?)>[];
  String secondIdValue = secondId;
  JsonObject Function(Uri url, JsonObject body)? handle;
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
        },
      }),
    );
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

class _Response extends Stream<List<int>> implements HttpClientResponse {
  _Response(this.json);
  final String json;
  @override
  int get statusCode => 200;
  @override
  StreamSubscription<List<int>> listen(
    void Function(List<int>)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) => Stream.value(utf8.encode(json)).listen(
    onData,
    onError: onError,
    onDone: onDone,
    cancelOnError: cancelOnError,
  );
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

void main() {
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
