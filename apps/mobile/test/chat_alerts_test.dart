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
    'only a live, unmuted direct message outside the open chat plays',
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
      sounds.update(incoming, audible: true, openChat: 'c');
      for (final override in [
        {'is_own': true},
        {'sender_user_id': 'me'},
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
    final call = {
      'id': 'offer',
      'direction': 'INCOMING',
      'state': 'RINGING',
      'deadline_at': DateTime.now()
          .add(const Duration(seconds: 2))
          .toIso8601String(),
    };
    sounds.ringing(call);
    await tester.pump(const Duration(seconds: 5));
    expect(played, ['voice-call', 'stop']);
    sounds.ringing({...call, 'deadline_at': '2000-01-01T00:00:00Z'});
    await tester.pump();
    expect(played, hasLength(2));
  });
}
