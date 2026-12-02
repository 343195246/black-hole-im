import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test(
    'a disabled refresh notifies the workspace for the original session',
    () async {
      final upstream = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      final paths = <String>[];
      upstream.listen((request) async {
        paths.add(request.uri.path);
        await request.drain<void>();
        final response = request.response;
        response.headers.contentType = ContentType.json;
        switch (request.uri.path) {
          case '/v1/devices':
            response.statusCode = 401;
            response.write('{"error":{"code":"TOKEN_EXPIRED"}}');
          case '/v1/auth/device-challenges':
            response.write(
              '{"data":{"challenge_id":"challenge","nonce":"proof"}}',
            );
          case '/v1/auth/refresh':
            response.statusCode = 403;
            response.write('{"error":{"code":"ACCOUNT_DISABLED"}}');
        }
        await response.close();
      });
      final api = ImApi(
        baseUri: Uri.parse('http://127.0.0.1:${upstream.port}'),
        allowFixture: true,
      );
      final disabled = <Session>[];
      api.onAccountDisabled = disabled.add;
      const session = Session(
        'expired',
        'device',
        DeviceStatus.active,
        refreshToken: 'refresh',
      );
      try {
        await expectLater(
          api.devices(session),
          throwsA(
            isA<ImApiError>().having((e) => e.code, 'code', 'ACCOUNT_DISABLED'),
          ),
        );
        expect(disabled, [session]);
        expect(paths, [
          '/v1/devices',
          '/v1/auth/device-challenges',
          '/v1/auth/refresh',
        ]);
      } finally {
        api.close();
        await upstream.close(force: true);
      }
    },
  );

  for (final rangeSupported in [true, false])
    test(
      'native video yields and caches verified bytes with Range support=$rangeSupported',
      () async {
        final plain = Uint8List(videoChunkSize + 8);
        plain.fillRange(0, videoChunkSize, 17);
        plain.fillRange(videoChunkSize, plain.length, 23);
        final sealed = await sealFixtureAttachment(plain, 'clip.mp4');
        final item = FixtureAttachment.fromPayload(
          attachmentMarker +
              jsonEncode({...sealed.metadata, 'id': 'test-video'}),
          ['test-video'],
        )!;
        expect(item.chunkedVideo, isTrue);
        final upstream = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        final origin = 'http://127.0.0.1:${upstream.port}';
        final sendTail = Completer<void>();
        String? requestedRange;
        var transfers = 0;
        upstream.listen((request) async {
          final response = request.response;
          if (request.uri.path == '/v1/media/blob/download/test') {
            transfers++;
            requestedRange = request.headers.value(HttpHeaders.rangeHeader);
            response.contentLength = sealed.bytes.length;
            if (rangeSupported) {
              response.statusCode = 206;
              response.headers.set(
                HttpHeaders.contentRangeHeader,
                'bytes 0-${sealed.bytes.length - 1}/${sealed.bytes.length}',
              );
            }
            response.bufferOutput = false;
            response.add(
              Uint8List.sublistView(
                sealed.bytes,
                0,
                videoChunkSize + attachmentTagSize,
              ),
            );
            await response.flush();
            await sendTail.future;
            response.add(
              Uint8List.sublistView(
                sealed.bytes,
                videoChunkSize + attachmentTagSize,
              ),
            );
          } else {
            response.headers.contentType = ContentType.json;
            response.write(
              jsonEncode({
                'data': request.uri.path == '/healthz'
                    ? {'fixture_mode': true}
                    : {'download_url': '$origin/v1/media/blob/download/test'},
              }),
            );
          }
          await response.close();
        });
        final api = ImApi(baseUri: Uri.parse(origin), allowFixture: true);
        final native = HttpClient();
        final source = await api.openFixtureVideo(
          const Session('test-token', 'device-1', DeviceStatus.active),
          item,
        );
        try {
          final request = await native.getUrl(source.url);
          request.headers.set(
            HttpHeaders.rangeHeader,
            'bytes=${videoChunkSize - 5}-${videoChunkSize + 4}',
          );
          final response = await request.close().timeout(
            const Duration(seconds: 5),
          );
          expect(response.statusCode, 206);
          expect(response.contentLength, 10);
          final chunks = StreamIterator(response);
          expect(
            await chunks.moveNext().timeout(const Duration(seconds: 5)),
            isTrue,
          );
          expect(chunks.current, List.filled(5, 17));
          expect(requestedRange, 'bytes=0-${sealed.bytes.length - 1}');
          sendTail.complete();
          expect(
            await chunks.moveNext().timeout(const Duration(seconds: 5)),
            isTrue,
          );
          expect(chunks.current, List.filled(5, 23));
          expect(await chunks.moveNext(), isFalse);
          final replay = await native.getUrl(source.url);
          replay.headers.set(
            HttpHeaders.rangeHeader,
            'bytes=$videoChunkSize-${videoChunkSize + 1}',
          );
          final cached = await replay.close();
          expect(await cached.expand((bytes) => bytes).toList(), [23, 23]);
          expect(transfers, 1);
        } finally {
          if (!sendTail.isCompleted) sendTail.complete();
          native.close(force: true);
          await source.close();
          api.close();
          await upstream.close(force: true);
        }
      },
    );

  test('a restarted client retries the exact persisted fixture request', () async {
    final directory = await Directory.systemTemp.createTemp('blackhole-outbox-test-');
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final requests = <JsonObject>[];
    server.listen((request) async {
      request.response.headers.contentType = ContentType.json;
      if (request.uri.path == '/healthz') {
        request.response.write('{"data":{"fixture_mode":true}}');
      } else {
        requests.add(jsonDecode(await utf8.decoder.bind(request).join()) as JsonObject);
        if (requests.length == 1) {
          request.response.statusCode = 503;
          request.response.write('{"error":{"code":"TEMPORARILY_UNAVAILABLE"}}');
        } else {
          request.response.write('{"data":{"message_id":"msg_1"}}');
        }
      }
      await request.response.close();
    });
    ImApi client() => ImApi(
      baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
      allowFixture: true,
      localState: () async => directory,
    );
    final first = client();
    final restarted = client();
    const session = Session('test-token', 'device-1', DeviceStatus.active);
    final draft = {
      'conversation_id': 'conv_1',
      'client_message_id': fixtureUuid(),
      'envelopes': [{'ciphertext': base64Encode(utf8.encode('合成消息'))}],
    };
    try {
      await expectLater(first.sendFixture(session, draft), throwsA(isA<ImApiError>()));
      first.close();
      final restored = await restarted.pendingFixtureMessage(session, 'conv_1');
      expect(restored, draft);
      expect(restarted.fixtureDraftText(restored!), '合成消息');
      await restarted.sendFixture(session, restored);
      expect(requests, [draft, draft]);
      expect(await restarted.pendingFixtureMessage(session, 'conv_1'), isNull);
    } finally {
      first.close();
      restarted.close();
      await server.close(force: true);
      await directory.delete(recursive: true);
    }
  });

  test('SMS and password authentication use the public v1 contract', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final requests = <JsonObject>[];
    server.listen((request) async {
      final body = await utf8.decoder.bind(request).join();
      requests.add({
        'method': request.method,
        'path': request.uri.path,
        'auth': request.headers.value(HttpHeaders.authorizationHeader),
        'body': jsonDecode(body),
      });
      request.response.headers.contentType = ContentType.json;
      if (request.uri.path.endsWith('sms-verifications')) {
        request.response.statusCode = 202;
        request.response.write(
          jsonEncode({
            'data': {'verification_id': 'sms1'},
          }),
        );
      } else if (request.uri.path.endsWith('register')) {
        request.response.statusCode = 201;
        request.response.write(
          jsonEncode({
            'data': {'username': 'alice'},
          }),
        );
      } else {
        request.response.write(
          jsonEncode({
            'data': {
              'access_token': 'session',
              'device_id': 'mobile',
              'device_status': 'PENDING_VERIFICATION',
            },
          }),
        );
      }
      await request.response.close();
    });
    final api = ImApi(
      baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
      allowFixture: true,
    );
    try {
      final verification = await api.requestSms('+8612345678901');
      expect(verification.resendAfter, 60);
      await api.register(
        verification.id,
        '012345',
        'alice',
        'example password',
      );
      await expectLater(
        api.login('alice', 'example password'),
        throwsA(
          isA<ImApiError>().having(
            (error) => error.code,
            'code',
            'REQUEST_INVALID',
          ),
        ),
      );
      final session = await api.login('+8612345678901', 'example password');
      expect(session.status, DeviceStatus.pending);
      expect(requests.map((request) => request['path']), [
        '/v1/auth/sms-verifications',
        '/v1/auth/register',
        '/v1/auth/login',
      ]);
      expect(requests.map((request) => request['auth']), everyElement(isNull));
      expect(requests[0]['body'], {'phone_number': '+8612345678901'});
      expect(
        (requests[1]['body'] as JsonObject)['verification_code'],
        '012345',
      );
      expect(
        (requests[2]['body'] as JsonObject)['username_or_phone'],
        '+8612345678901',
      );
    } finally {
      api.close();
      await server.close(force: true);
    }
  });

  test(
    'fixture operations reject a service without the fixture capability',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      final paths = <String>[];
      server.listen((request) async {
        paths.add(request.uri.path);
        request.response.headers.contentType = ContentType.json;
        request.response.write(
          jsonEncode({
            'data': {'fixture_mode': false},
          }),
        );
        await request.response.close();
      });
      final api = ImApi(
        baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
        allowFixture: true,
      );
      try {
        await expectLater(
          api.activateFixtureDevice(
            const Session('session', 'mobile', DeviceStatus.pending),
          ),
          throwsA(
            isA<ImApiError>().having((e) => e.code, 'code', 'FIXTURE_REQUIRED'),
          ),
        );
        expect(paths, ['/healthz']);
      } finally {
        api.close();
        await server.close(force: true);
      }
    },
  );

  test('management actions use authenticated v1 routes', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final calls = <(String, String, String?, String?)>[];
    server.listen((request) async {
      final body = await utf8.decoder.bind(request).join();
      calls.add((
        request.method,
        request.uri.toString(),
        request.headers.value(HttpHeaders.authorizationHeader),
        body.isEmpty ? null : body,
      ));
      if (request.method == 'DELETE' || request.method == 'PUT') {
        request.response.statusCode = 204;
      } else {
        request.response.headers.contentType = ContentType.json;
        request.response.write(
          request.uri.path == '/v1/blocks'
              ? '{"data":{"items":[]}}'
              : '{"data":{}}',
        );
      }
      await request.response.close();
    });
    final api = ImApi(
      baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
      allowFixture: true,
    );
    const session = Session('token', 'mobile', DeviceStatus.active);
    try {
      await api.removeContact(session, 'usr_bob');
      await api.setBlocked(session, 'usr_bob', true);
      await api.blocks(session, page: 'next');
      await api.setBlocked(session, 'usr_bob', false);
      await api.updateConversationSettings(session, 'conv_a', muted: false);
      await api.recallMessage(session, 'msg_a');
      await api.deleteMessageView(session, 'msg_a');
      expect(calls, [
        ('DELETE', '/v1/contacts/usr_bob', 'Bearer token', null),
        ('PUT', '/v1/blocks/usr_bob', 'Bearer token', null),
        ('GET', '/v1/blocks?page_token=next', 'Bearer token', null),
        ('DELETE', '/v1/blocks/usr_bob', 'Bearer token', null),
        (
          'PATCH',
          '/v1/conversations/conv_a/settings',
          'Bearer token',
          '{"muted":false}',
        ),
        ('POST', '/v1/messages/msg_a/recall', 'Bearer token', null),
        ('DELETE', '/v1/messages/msg_a/view', 'Bearer token', null),
      ]);
    } finally {
      api.close();
      await server.close(force: true);
    }
  });

  test(
    'conversation pages resolve legacy peer IDs without replacing routing IDs',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      final lookups = <String?>[];
      server.listen((request) async {
        final JsonObject data;
        if (request.uri.path == '/v1/users/search') {
          lookups.add(request.uri.queryParameters['q']);
          data = {
            'items': [
              {'user_id': 'usr_peer', 'username': 'alice'},
            ],
          };
        } else {
          data = {
            'items': [
              {'conversation_id': 'conv_a', 'peer_user_id': 'usr_peer'},
              {
                'conversation_id': 'conv_b',
                'peer_user_id': 'usr_b',
                'peer_username': 'bob',
              },
            ],
            'next_page_token': 'next',
          };
        }
        request.response.headers.contentType = ContentType.json;
        request.response.write(jsonEncode({'data': data}));
        await request.response.close();
      });
      final api = ImApi(
        baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
        allowFixture: true,
      );
      final session = Session('token', 'mobile', DeviceStatus.active);
      try {
        final page = await api.conversations(session);
        final items = resultItems(page);
        expect(items.first['peer_username'], 'alice');
        expect(items.first['peer_user_id'], 'usr_peer');
        expect(items.last['peer_username'], 'bob');
        expect(page['next_page_token'], 'next');
        await api.conversations(session, page: 'next');
        expect(lookups, ['usr_peer']);
      } finally {
        api.close();
        await server.close(force: true);
      }
    },
  );

  test('remote plaintext service URLs are rejected', () {
    expect(
      () => ImApi(baseUri: Uri.parse('http://example.com'), allowFixture: true),
      throwsA(isA<ImApiError>().having((e) => e.code, 'code', 'CONFIGURATION')),
    );
  });
}
