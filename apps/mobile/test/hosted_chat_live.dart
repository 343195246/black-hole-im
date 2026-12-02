// Run explicitly with a migrated loopback IM_DATABASE_URL and a built backend:
// flutter test --no-pub test/hosted_chat_live.dart
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:black_hole_im/api/im_api.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

class _NativeHttp extends HttpOverrides {}

Future<({SecureServerSocket listener, HttpClient Function() client})> tls(
  Directory temp,
) async {
  final fallback = File(
    '${Platform.environment['ProgramFiles']}/Git/usr/bin/openssl.exe',
  );
  final openssl = Platform.isWindows && await fallback.exists()
      ? fallback.path
      : 'openssl';
  final cert = '${temp.path}/cert.pem', key = '${temp.path}/key.pem';
  final config = File('${temp.path}/openssl.cnf');
  await config.writeAsString(
    '[req]\ndistinguished_name=dn\nx509_extensions=local\n[dn]\n[local]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nextendedKeyUsage=serverAuth\n',
  );
  final generated = await Process.run(openssl, [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-sha256',
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
    '-config',
    config.path,
    '-keyout',
    key,
    '-out',
    cert,
  ]);
  if (generated.exitCode != 0)
    throw StateError('Could not create the loopback TLS test certificate');
  final serverContext = SecurityContext()
    ..useCertificateChain(cert)
    ..usePrivateKey(key);
  final trusted = SecurityContext(withTrustedRoots: false)
    ..setTrustedCertificates(cert);
  final listener = await SecureServerSocket.bind(
    InternetAddress.loopbackIPv4,
    0,
    serverContext,
  );
  return (
    listener: listener,
    client: () => HttpOverrides.runWithHttpOverrides(
      () => HttpClient(context: trusted),
      _NativeHttp(),
    ),
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('Flutter and DesktopApi exchange MLS messages and read receipts over private-instance TLS', () async {
    final db = Uri.parse(Platform.environment['IM_DATABASE_URL'] ?? '');
    expect(['127.0.0.1', 'localhost', '::1'], contains(db.host));
    final suffix = fixtureUuid();
    final node = (await Process.run('node', [
      '-p',
      'process.execPath',
    ])).stdout.toString().trim();
    final temp = await Directory.systemTemp.createTemp('mobile-mls-');
    addTearDown(() => temp.delete(recursive: true));
    final transport = await tls(temp);
    final listener = transport.listener;
    final connections = <Socket>{};
    addTearDown(() async {
      await listener.close();
      for (final connection in connections.toList()) {
        connection.destroy();
      }
    });
    final https = Uri.parse('https://127.0.0.1:${listener.port}');
    final key = base64UrlEncode(
      List.generate(32, (_) => Random.secure().nextInt(256)),
    ).replaceAll('=', '');
    final server = await Process.start(
      node,
      [
        '--import',
        File('test/loopback_sms.mjs').absolute.uri.toString(),
        'dist/main.js',
        '--production',
      ],
      workingDirectory: '../../backend',
      environment: {
        'IM_APP_ID': 'mobile-$suffix',
        'IM_ADDR': '127.0.0.1:0',
        'IM_DEV_FIXTURES': '0',
        'IM_DEV_SMS_CODE': '',
        'IM_DEV_RECOVERY_MAIL_CODE': '',
        'IM_CLOUD_CONTENT_KEY': sha256
            .convert(utf8.encode(fixtureUuid()))
            .toString(),
        'IM_MEDIA_ORIGIN': https.origin,
        'IM_INITIAL_ACCESS_MODE': 'PUBLIC',
        'IM_INSTANCE_ACCESS_KEY_SHA256': sha256
            .convert(utf8.encode(key))
            .toString(),
        'IM_SIGNING_KEY': suffix,
        'NODE_ENV': 'production',
      },
    );
    addTearDown(() async {
      server.kill();
      await server.exitCode;
    });
    unawaited(server.stderr.drain<void>());
    final lines = server.stdout
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .asBroadcastStream();
    final start = await lines.firstWhere(
      (line) => line.contains('listening at http://127.0.0.1:'),
    );
    final origin = Uri.parse(start.substring(start.indexOf('http://')));
    listener.listen((client) async {
      connections.add(client);
      final upstream = await Socket.connect(
        InternetAddress.loopbackIPv4,
        origin.port,
      );
      connections.add(upstream);
      void close() {
        client.destroy();
        upstream.destroy();
        connections.remove(client);
        connections.remove(upstream);
      }

      upstream.listen(client.add, onDone: close, onError: (_) => close());
      client.listen(upstream.add, onDone: close, onError: (_) => close());
    });
    FlutterSecureStorage.setMockInitialValues({});

    final probe = ImApi(
      baseUri: https,
      allowFixture: false,
      client: transport.client(),
    );
    late final String instance;
    try {
      await probe.discover();
      fail('Private instance discovery should require a key');
    } on ImApiError catch (e) {
      expect(e.code, 'INSTANCE_KEY_REQUIRED');
      instance = e.challengedInstance!;
    }
    probe.close();
    Future<({ImApi api, Session session, String user, String fingerprint})>
    account(String name) async {
      final api = ImApi(
        baseUri: https,
        instanceId: instance,
        signedDevices: true,
        supportsMls: true,
        allowFixture: false,
        accessKey: key,
        client: transport.client(),
        localState: () async => temp,
      );
      final phone = '+1999${100000000 + Random.secure().nextInt(899999999)}';
      final discovered = await api.discover();
      expect(discovered['instance_id'], instance);
      expect(discovered['connection_mode'], 'KEY');
      final delivered = lines.firstWhere(
        (line) => line.startsWith('mobile-test-sms $phone '),
      );
      final code = await api.requestSms(phone);
      await api.register(
        code.id,
        (await delivered).split(' ').last,
        name,
        'local-test',
      );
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
      final socket = await api.connectRealtime();
      await socket.close();
      await api.registerPush(
        session,
        platform: 'ANDROID',
        token: 'synthetic-$name-$suffix',
      );
      await api.unregisterPush(session);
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
    final peer = await Process.start(
      node,
      [File('../desktop/scripts/peer-mls.mjs').absolute.path],
      environment: {'NODE_EXTRA_CA_CERTS': '${temp.path}/cert.pem'},
    );
    unawaited(peer.stderr.drain<void>());
    final replies = StreamIterator(
      peer.stdout.transform(utf8.decoder).transform(const LineSplitter()),
    );
    var requestId = 0;
    var closed = false;
    addTearDown(() async {
      if (!closed) peer.kill();
      await peer.exitCode;
      await replies.cancel();
    });
    Future<dynamic> rpc(String op, [JsonObject args = const {}]) async {
      final id = ++requestId;
      peer.stdin.writeln(jsonEncode({'id': id, 'op': op, ...args}));
      await peer.stdin.flush();
      if (!await replies.moveNext().timeout(const Duration(seconds: 25)))
        throw StateError('Desktop peer exited during $op');
      final result = jsonDecode(replies.current);
      if (result['id'] != id || result['ok'] != true)
        throw StateError('Desktop $op failed: ${result['error']}');
      return result['value'];
    }

    await rpc('open', {
      'url': https.origin,
      'instanceId': instance,
      'accessKey': key,
    });
    final phone = '+1999${100000000 + Random.secure().nextInt(899999999)}';
    final delivered = lines.firstWhere(
      (line) => line.startsWith('mobile-test-sms $phone '),
    );
    final code = await rpc('requestSms', {'phone': phone});
    await rpc('register', {
      'verificationId': code['verification_id'],
      'code': (await delivered).split(' ').last,
      'username': 'DesktopPeer',
      'password': 'local-test',
    });
    await rpc('login', {'phone': phone, 'password': 'local-test'});
    final active = await rpc('activate');
    expect(active['device_status'], 'ACTIVE');
    await rpc('replenishKeys');
    final profile = await rpc('profile');
    final fingerprint = await rpc('deviceFingerprint');
    await rpc('requestFriend', {'userId': a.user});
    final pending = resultItems(await a.api.requests(a.session)).single;
    await a.api.decideRequest(
      a.session,
      stringField(pending, 'request_id'),
      true,
    );
    final room = await a.api.openDirect(a.session, profile['user_id']);
    final toTrust = await a.api.unverifiedPeers(a.session, room);
    expect(toTrust.single.fingerprint, fingerprint);
    final desktopTrust = await rpc('unverifiedDevices', {
      'conversationId': room,
    });
    expect(desktopTrust.single['fingerprint'], a.fingerprint);
    await a.api.trustPeers(a.session, room, toTrust);
    await a.api.prepareMls(a.session,room);
    await rpc('trustDevices', {
      'conversationId': room,
      'reviewed': desktopTrust,
    });
    final first = await a.api.sendFixture(
      a.session,
      await a.api.fixtureMessage(
        a.session,
        room,
        'Flutter to Electron',
        encryptionMode: 'MLS_1',
      ),
    );
    final received = resultItems(await rpc('history', {'conversationId': room}))
        .single;
    expect(received['message_id'], first['message_id']);
    expect(received['fixture_text'], 'Flutter to Electron');
    await rpc('markRead', {'conversationId': room, 'seq': received['seq']});
    expect(
      resultItems(await a.api.history(a.session, room)).single['read_by_peer'],
      true,
    );
    final reply = await rpc('send', {
      'conversationId': room,
      'message': 'Electron to Flutter',
      'encryptionMode': 'E2EE',
    });
    final history = resultItems(await a.api.history(a.session, room));
    final returned = history.singleWhere(
      (r) => r['message_id'] == reply['message_id'],
    );
    expect(jsonEncode(returned), isNot(contains('Electron to Flutter')));
    expect(
      await a.api.decryptText(a.session, room, returned),
      'Electron to Flutter',
    );
    await a.api.markRead(a.session, room, stringField(returned, 'seq'));
    final updated = resultItems(await rpc('history', {'conversationId': room}))
        .singleWhere((r) => r['message_id'] == reply['message_id']);
    expect(updated['read_by_peer'], true);
    await rpc('close');
    closed = true;
    await peer.stdin.close();
  }, timeout: const Timeout(Duration(minutes: 3)));
}
