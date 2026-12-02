// flutter test --no-pub test/chat_alerts_live.dart
// Requires a built backend and a migrated loopback IM_DATABASE_URL.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/api/realtime.dart';
import 'package:black_hole_im/chat_alerts.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

class _NativeHttp extends HttpOverrides {}

class _TestApi extends ImApi {
  _TestApi({
    required super.baseUri,
    required super.client,
    required super.localState,
  }) : super(allowFixture: true);
  bool allowSocket = true;

  @override
  Future<WebSocket> connectRealtime() async {
    if (!allowSocket) throw const SocketException('WebSocket unavailable');
    return super.connectRealtime();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test(
    'a strict node delivers new room messages and both incoming call tones',
    () async {
      final db = Uri.parse(Platform.environment['IM_DATABASE_URL'] ?? '');
      expect(['127.0.0.1', 'localhost', '::1'], contains(db.host));
      final temp = await Directory.systemTemp.createTemp('chat-sounds-');
      addTearDown(() => temp.delete(recursive: true));
      final secret = List.generate(
        32,
        (_) => Random.secure().nextInt(256),
      ).map((value) => value.toRadixString(16).padLeft(2, '0')).join();
      final backend = await Process.start(
        'node',
        ['dist/main.js', '--local-strict'],
        workingDirectory: '../../backend',
        environment: {
          'IM_APP_ID': 'sounds-${fixtureUuid()}', 'IM_ADDR': '127.0.0.1:0',
          'IM_DEV_FIXTURES': '1', 'IM_DEV_SMS_CODE': '012345',
          'IM_SIGNING_KEY': secret, 'IM_CLOUD_CONTENT_KEY': secret,
          // The two calls are declined before a media room is needed.
          'IM_CALLS_URL': 'ws://127.0.0.1:1',
          'LIVEKIT_API_KEY': 'fixture',
          'LIVEKIT_API_SECRET': secret,
        },
      );
      unawaited(backend.stderr.drain<void>());
      addTearDown(() async {
        backend.kill();
        await backend.exitCode;
      });
      final lines = backend.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter());
      final start = await lines.firstWhere(
        (line) => line.contains('listening at http://127.0.0.1:'),
      );
      final origin = Uri.parse(start.substring(start.indexOf('http://')));
      Future<({_TestApi api, Session session, String id})> account(
        String name,
      ) async {
        final api = _TestApi(
          baseUri: origin,
          localState: () async => temp,
          client: HttpOverrides.runWithHttpOverrides(
            () => HttpClient(),
            _NativeHttp(),
          ),
        );
        addTearDown(api.close);
        final phone = '+1999${100000000 + Random.secure().nextInt(899999999)}';
        final challenge = await api.requestSms(phone);
        await api.register(challenge.id, '012345', name, 'local-test');
        final session = await api.login(phone, 'local-test');
        expect((await api.activateFixtureDevice(session))['status'], 'ACTIVE');
        return (
          api: api,
          session: session,
          id: stringField(await api.userProfile(session), 'user_id'),
        );
      }

      final a = await account('Sender'), b = await account('Receiver');
      await a.api.invite(a.session, b.id);
      final request = resultItems(await b.api.requests(b.session)).single;
      await b.api.decideRequest(
        b.session,
        stringField(request, 'request_id'),
        true,
      );
      final rt = RealtimeSession(b.api, b.session);
      final sounds = ChatAlerts(
        listRooms: (page) => b.api.conversationSummaries(b.session, page: page),
      );
      final tones = StreamController<String>.broadcast();
      const channel = MethodChannel('blackhole/alerts');
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(channel, (call) async {
        tones.add(
          call.method == 'play'
              ? call.arguments['tone'] as String
              : call.method,
        );
        return null;
      });
      final subscription = rt.updates.listen(
        (event) => sounds.update(event, audible: true),
      );
      addTearDown(() async {
        rt.close();
        sounds.stop();
        await subscription.cancel();
        messenger.setMockMethodCallHandler(channel, null);
        await tones.close();
      });
      final baseline = rt.updates.firstWhere((u) => u.event == 'snapshot');
      rt.setForeground(true);
      await baseline.timeout(const Duration(seconds: 5));

      late String direct;
      for (final kind in ['DIRECT', 'GROUP', 'CHANNEL']) {
        late final String room;
        if (kind == 'DIRECT') {
          direct = room = await a.api.openDirect(a.session, b.id);
        } else {
          final group = await a.api.createGroup(
            a.session,
            'Test $kind',
            '',
            type: kind,
          );
          room = stringField(group, 'conversation_id');
          final invite = await a.api.inviteGroupMember(
            a.session,
            stringField(group, 'group_id'),
            b.id,
          );
          await b.api.decideGroupInvite(
            b.session,
            stringField(invite, 'invite_id'),
            true,
          );
        }
        final received = rt.updates.firstWhere(
          (u) =>
              u.event == 'message.receive' && u.data['conversation_id'] == room,
        );
        final sound = tones.stream.first;
        final draft = await a.api.fixtureMessage(
          a.session,
          room,
          'New $kind message',
          encryptionMode: 'CLOUD',
        );
        await a.api.sendFixture(a.session, draft);
        final update = await received.timeout(const Duration(seconds: 5));
        expect(update.live, isTrue);
        expect(update.data['is_own'], false);
        expect(update.data['content_state'], 'AVAILABLE');
        expect(
          await sound.timeout(const Duration(seconds: 5)),
          'message',
          reason: kind,
        );
        // A series of different rooms within the alert coalescing window sounds once.
        await Future<void>.delayed(const Duration(milliseconds: 800));
      }

      for (final mode in ['AUDIO', 'VIDEO']) {
        final incoming = rt.updates.firstWhere(
          (u) => u.event == 'call.updated',
        );
        final offer = await a.api.startCall(
          a.session,
          direct,
          fixtureUuid(),
          mode,
        );
        expect(
          (await incoming.timeout(const Duration(seconds: 5))).data['call_id'],
          offer['id'],
        );
        final state = await b.api.activeCall(b.session);
        final call = state['call'] as JsonObject;
        expect(state['enabled'], true);
        expect(call['direction'], 'INCOMING');
        expect(call['media_mode'], mode);
        expect(call['participation'], 'INVITED');
        expect(b.api.callServerTime, isNotNull);
        final played = tones.stream.firstWhere((tone) => tone != 'stop');
        sounds.ringing(call, serverTime: b.api.callServerTime);
        expect(
          await played.timeout(const Duration(seconds: 3)),
          mode == 'AUDIO' ? 'voice-call' : 'video-call',
        );
        final ended = rt.updates.firstWhere(
          (u) => u.event == 'call.updated' && u.data['call_id'] == offer['id'],
        );
        await b.api.callAction(
          b.session,
          stringField(offer, 'id'),
          fixtureUuid(),
          'DECLINE',
        );
        await ended.timeout(const Duration(seconds: 5));
        final after = await b.api.activeCall(b.session);
        expect(after['call'], isNull);
        final stopped = tones.stream.first;
        sounds.ringing(null);
        expect(await stopped.timeout(const Duration(seconds: 3)), 'stop');
      }

      rt.setForeground(false);
      b.api.allowSocket = false;
      Future<void> send(String text) async {
        final draft = await a.api.fixtureMessage(
          a.session,
          direct,
          text,
          encryptionMode: 'CLOUD',
        );
        await a.api.sendFixture(a.session, draft);
      }

      await send('Written while receiver was offline');
      final backfill = rt.updates.firstWhere(
        (u) => u.event == 'message.receive',
      );
      final heard = <String>[];
      final capture = tones.stream.listen(heard.add);
      addTearDown(capture.cancel);
      rt.setForeground(true);
      expect((await backfill.timeout(const Duration(seconds: 5))).live, false);
      final next = rt.updates.firstWhere((u) => u.event == 'message.receive');
      final sound = tones.stream.first;
      await send('Foreground delivery over REST only');
      expect((await next.timeout(const Duration(seconds: 20))).live, true);
      expect(await sound.timeout(const Duration(seconds: 3)), 'message');
      expect(heard, ['message']);
    },
    timeout: const Timeout(Duration(seconds: 90)),
  );
}
