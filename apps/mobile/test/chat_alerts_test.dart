import 'dart:async';

import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/api/realtime.dart';
import 'package:black_hole_im/chat_alerts.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  const channel = MethodChannel('blackhole/alerts');
  TestWidgetsFlutterBinding.ensureInitialized();
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  final played = <String>[];
  late ChatAlerts sounds;
  setUp(() {
    sounds = ChatAlerts();
    played.clear();
    messenger.setMockMethodCallHandler(channel, (call) async {
      played.add(
        call.method == 'play' ? call.arguments['tone'] as String : call.method,
      );
      return null;
    });
  });
  tearDown(() {
    sounds.stop();
    messenger.setMockMethodCallHandler(channel, null);
  });

  testWidgets(
    'muted, inactive, own, recalled and history messages stay silent',
    (tester) async {
      const peer = {
        'type': 'DIRECT',
        'peer_user_id': 'p',
        'conversation_id': 'c',
        'muted': false,
      };
      const data = {
        'conversation_id': 'c',
        'sender_user_id': 'p',
        'is_own': false,
        'content_state': 'AVAILABLE',
      };
      const incoming = RealtimeUpdate('message.receive', data, live: true);
      sounds.update(incoming, audible: true);
      sounds.update(
        const RealtimeUpdate('snapshot', {
          'conversations': [peer],
        }),
        audible: true,
      );
      sounds.update(
        const RealtimeUpdate('message.receive', data),
        audible: true,
      );
      sounds.update(incoming, audible: false);
      for (final override in [
        {'is_own': true},
        {'content_state': 'RECALLED'},
      ]) {
        sounds.update(
          RealtimeUpdate('message.receive', {...data, ...override}, live: true),
          audible: true,
        );
      }
      sounds.update(
        RealtimeUpdate('conversation.updated', {
          'conversation': {...peer, 'muted': true},
        }),
        audible: true,
      );
      sounds.update(incoming, audible: true);
      await tester.pump();
      expect(played, isEmpty);
      sounds.remember(peer);
      sounds.update(incoming, audible: true);
      sounds.update(incoming, audible: true);
      await tester.pump();
      expect(played, ['message']);
    },
  );

  for (final type in ['DIRECT', 'GROUP', 'CHANNEL']) {
    testWidgets('a live $type message sounds while reading the chat', (
      tester,
    ) async {
      sounds.remember({
        'type': type,
        'conversation_id': 'room',
        'muted': false,
      });
      sounds.update(
        RealtimeUpdate('message.receive', {
          'message_id': 'msg',
          'sender_user_id': type == 'CHANNEL' ? 'room' : 'sender',
          'conversation_id': 'room',
          'is_own': false,
          'content_state': 'AVAILABLE',
        }, live: true),
        audible: true,
      );
      await tester.pump();
      expect(played, ['message']);
    });
  }

  for (final disposition in ['audible', 'muted', 'recalled', 'background']) {
    testWidgets('first message in a new room checks settings: $disposition', (
      tester,
    ) async {
      final reply = Completer<JsonObject>();
      final pages = <String?>[];
      sounds = ChatAlerts(
        listRooms: (page) async {
          pages.add(page);
          return page == null
              ? {'items': [], 'next_page_token': 'second'}
              : reply.future;
        },
      );
      const message = {
        'conversation_id': 'new-room',
        'message_id': 'msg',
        'is_own': false,
        'content_state': 'AVAILABLE',
      };
      sounds.update(
        const RealtimeUpdate('conversation.updated', {
          'conversation_id': 'new-room',
          'visible': true,
          'version': '1',
        }),
        audible: true,
      );
      sounds.update(
        const RealtimeUpdate('message.receive', message, live: true),
        audible: true,
      );
      await tester.pump();
      expect(pages, [null, 'second']);
      if (disposition == 'recalled') {
        sounds.update(
          const RealtimeUpdate('message.recall', message),
          audible: true,
        );
      }
      if (disposition == 'background') sounds.stop();
      reply.complete({
        'items': [
          {'conversation_id': 'new-room', 'muted': disposition == 'muted'},
        ],
      });
      await tester.pump();
      expect(played, disposition == 'audible' ? ['message'] : isEmpty);
    });
  }

  testWidgets(
    'polling keeps one ring and accepting or leaving the foreground stops repeats',
    (tester) async {
      const incoming = {
        'id': 'offer',
        'direction': 'INCOMING',
        'state': 'RINGING',
        'muted': false,
      };
      sounds.ringing({...incoming, 'muted': true});
      sounds.ringing({...incoming, 'direction': 'OUTGOING'});
      sounds.ringing(incoming);
      sounds.ringing(incoming);
      await tester.pump(const Duration(seconds: 4));
      expect(played, ['voice-call', 'voice-call']);
      sounds.ringing({...incoming, 'state': 'CONNECTING'});
      await tester.pump(const Duration(seconds: 8));
      expect(played.last, 'stop');
      expect(played, hasLength(3));
      sounds.ringing({...incoming, 'media_mode': 'VIDEO'});
      await tester.pump(const Duration(milliseconds: 3800));
      expect(played.sublist(3), ['video-call', 'video-call']);
      sounds.stop();
      await tester.pump(const Duration(seconds: 8));
      expect(played.sublist(5), ['stop']);
    },
  );

  testWidgets('an unanswered call falls silent at its deadline while offline', (
    tester,
  ) async {
    final nodeTime = DateTime.utc(2000);
    final call = {
      'id': 'offer',
      'direction': 'INCOMING',
      'state': 'RINGING',
      'deadline_at': nodeTime.add(const Duration(seconds: 2)).toIso8601String(),
    };
    sounds.ringing(call, serverTime: nodeTime);
    await tester.pump(const Duration(seconds: 1));
    sounds.ringing(call, serverTime: nodeTime);
    await tester.pump(const Duration(seconds: 1));
    expect(played, ['voice-call', 'stop']);
    sounds.ringing(call, serverTime: nodeTime);
    sounds.ringing({
      ...call,
      'id': 'another',
      'deadline_at': '2000-01-01T00:00:00Z',
    }, serverTime: nodeTime);
    await tester.pump();
    expect(played, hasLength(2));
  });
}
