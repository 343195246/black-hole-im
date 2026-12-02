// Run explicitly with a migrated loopback IM_DATABASE_URL and a built backend:
// flutter test --no-pub test/hosted_chat_live.dart
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:black_hole_im/api/im_api.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

class _NativeHttp extends HttpOverrides {}

// Terminate the test transport at the private loopback fixture. All requests
// still use ImApi's production device proofs and instance binding.
class _LoopbackTransport implements HttpClient {
  _LoopbackTransport(this.origin);
  final Uri origin;
  final client = HttpOverrides.runWithHttpOverrides(
    () => HttpClient(),
    _NativeHttp(),
  );
  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) {
    if (url.scheme != 'https' ||
        url.host != '127.0.0.1' ||
        url.port != origin.port)
      throw StateError('Unexpected origin');
    return client.openUrl(method, url.replace(scheme: 'http'));
  }

  @override
  void close({bool force = false}) => client.close(force: force);
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
  @override
  set connectionTimeout(Duration? value) => client.connectionTimeout = value;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('mobile MLS client exchanges direct, group, and channel messages through the relay', () async {
    final db = Uri.parse(Platform.environment['IM_DATABASE_URL'] ?? '');
    expect(['127.0.0.1', 'localhost', '::1'], contains(db.host));
    final suffix = fixtureUuid();
    final node = (await Process.run('node', [
      '-p',
      'process.execPath',
    ])).stdout.toString().trim();
    final server = await Process.start(
      node,
      ['dist/main.js', '--local-strict'],
      workingDirectory: '../../backend',
      environment: {
        'IM_APP_ID': 'mobile-$suffix',
        'IM_ADDR': '127.0.0.1:0',
        'IM_DEV_FIXTURES': '1',
        'IM_DEV_SMS_CODE': '012345',
        'IM_SIGNING_KEY': suffix,
        'NODE_ENV': 'test',
      },
    );
    addTearDown(() async {
      server.kill();
      await server.exitCode;
    });
    unawaited(server.stderr.drain<void>());
    final start = await server.stdout
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .firstWhere((line) => line.contains('listening at http://127.0.0.1:'));
    final origin = Uri.parse(start.substring(start.indexOf('http://')));
    final https = origin.replace(scheme: 'https');
    FlutterSecureStorage.setMockInitialValues({});
    final temp = await Directory.systemTemp.createTemp('mobile-mls-');
    addTearDown(() => temp.delete(recursive: true));
    final probe = ImApi(
      baseUri: https,
      allowFixture: false,
      client: _LoopbackTransport(origin),
    );
    final instance = stringField(await probe.discover(), 'instance_id');
    probe.close();
    Future<({ImApi api, Session session, String user, String fingerprint})>
    account(String name) async {
      final api = ImApi(
        baseUri: https,
        instanceId: instance,
        signedDevices: true,
        supportsMls: true,
        allowFixture: false,
        client: _LoopbackTransport(origin),
        localState: () async => temp,
      );
      final phone = '+1999${100000000 + Random.secure().nextInt(899999999)}';
      final code = await api.requestSms(phone);
      await api.register(code.id, '012345', name, 'local-test');
      final pending = await api.login(phone, 'local-test');
      expect((await api.activateFixtureDevice(pending))['status'], 'ACTIVE');
      final session = await api.login(phone, 'local-test');
      expect(session.deviceId, pending.deviceId);
      final user = stringField(await api.userProfile(session), 'user_id');
      final fingerprint = await api.deviceFingerprint(session.deviceId);
      addTearDown(() async {
        try {
          await api.logout(session);
        } finally {
          api.close();
        }
      });
      await api.replenishPackages(session);
      return (api: api, session: session, user: user, fingerprint: fingerprint);
    }

    final a = await account('Alice');
    final b = await account('Bob');
    await a.api.invite(a.session, b.user);
    final request = resultItems(await b.api.requests(b.session)).single;
    await b.api.decideRequest(
      b.session,
      stringField(request, 'request_id'),
      true,
    );
    for (final kind in ['DIRECT', 'GROUP', 'CHANNEL']) {
      late final String room;
      if (kind == 'DIRECT') {
        room = await a.api.openDirect(
          a.session,
          b.user,
          encryptionMode: a.api.defaultChatMode,
        );
      } else {
        final group = await a.api.createGroup(
          a.session,
          'test $kind',
          '',
          type: kind,
        );
        room = stringField(group, 'conversation_id');
        final invite = await a.api.inviteGroupMember(
          a.session,
          stringField(group, 'group_id'),
          b.user,
        );
        await b.api.decideGroupInvite(
          b.session,
          stringField(invite, 'invite_id'),
          true,
        );
      }
      for (final (self, peer) in [(a, b), (b, a)]) {
        final unknown = await self.api.unverifiedPeers(self.session, room);
        expect(unknown.single.fingerprint, peer.fingerprint);
        await self.api.trustPeers(self.session, room, unknown);
      }
      await a.api.prepareMls(a.session, room);
      final text = 'Private $kind message';
      final draft = await a.api.fixtureMessage(
        a.session,
        room,
        text,
        encryptionMode: 'MLS_1',
      );
      final ack = await a.api.sendFixture(a.session, draft);
      final history = resultItems(await b.api.history(b.session, room));
      final row = history.singleWhere(
        (v) => v['message_id'] == ack['message_id'],
      );
      expect(jsonEncode(row), isNot(contains(text)));
      expect(await b.api.decryptText(b.session, room, row), text);
    }
  }, timeout: const Timeout(Duration(minutes: 3)));
}
