import 'dart:async';

import 'package:flutter/services.dart';

import 'api/im_api.dart';
import 'api/realtime.dart';

/// Local to the selected server. The native owner prevents a late stop from a
/// previous server from silencing the newly selected one.
class ChatAlerts {
  static const _channel = MethodChannel('blackhole/alerts');
  static int _nextOwner = 0;
  final _owner = ++_nextOwner;
  final _peers = <String, String>{};
  final _messageGap = Stopwatch();
  ({String id, String tone})? _ring;
  Timer? _repeat;
  Timer? _expiry;
  bool _played = false;

  void remember(JsonObject room) {
    final id = room['conversation_id'];
    if (id is! String) return;
    if (room['type'] == 'DIRECT' &&
        room['muted'] == false &&
        room['peer_user_id'] is String) {
      _peers[id] = room['peer_user_id'] as String;
    } else {
      _peers.remove(id);
    }
  }

  void update(
    RealtimeUpdate update, {
    required bool audible,
    String? openChat,
  }) {
    final data = update.data;
    if (update.event == 'snapshot' && data['conversations'] is List) {
      _peers.clear();
      (data['conversations'] as List).whereType<JsonObject>().forEach(remember);
    }
    if (update.event == 'conversation.updated') {
      if (data['visible'] == false) {
        _peers.remove(data['conversation_id']);
      } else if (data['conversation'] case final JsonObject room) {
        remember(room);
      }
    }
    if (!audible ||
        _ring != null ||
        !update.live ||
        update.event != 'message.receive' ||
        data['is_own'] != false ||
        data['content_state'] != 'AVAILABLE')
      return;
    final conversation = data['conversation_id'];
    final peer = _peers[conversation];
    if (peer == null ||
        peer != data['sender_user_id'] ||
        conversation == openChat)
      return;
    if (_messageGap.isRunning && _messageGap.elapsedMilliseconds < 750) return;
    _messageGap
      ..reset()
      ..start();
    _play('message');
  }

  Future<void> _command(String method, [String? tone]) async {
    try {
      await _channel.invokeMethod<void>(method, {
        'owner': _owner,
        'tone': tone,
      });
    } on PlatformException {
      // The OS can decline sound while interrupted. Chat remains usable.
    } on MissingPluginException {
      // This channel is only registered by the mobile hosts.
    }
  }

  void _play(String tone) {
    _played = true;
    unawaited(_command('play', tone));
  }

  void ringing(JsonObject? call) {
    final id = call?['id'];
    if (id is! String ||
        call?['state'] != 'RINGING' ||
        call?['direction'] != 'INCOMING' ||
        call?['muted'] == true) {
      if (_ring != null || call != null) stop();
      return;
    }
    final deadline = DateTime.tryParse(call?['deadline_at'] as String? ?? '');
    final remaining =
        deadline?.difference(DateTime.now()) ?? const Duration(seconds: 35);
    if (remaining <= Duration.zero) {
      stop();
      return;
    }
    final video = call?['media_mode'] == 'VIDEO';
    final ring = (id: id, tone: video ? 'video-call' : 'voice-call');
    if (_ring == ring) return;
    stop();
    _ring = ring;
    _play(ring.tone);
    // Each master includes the quiet interval before the next phrase.
    _repeat = Timer.periodic(
      Duration(milliseconds: video ? 3800 : 4000),
      (_) => _play(ring.tone),
    );
    _expiry = Timer(remaining, stop);
  }

  void stop() {
    _ring = null;
    _repeat?.cancel();
    _expiry?.cancel();
    if (_played) unawaited(_command('stop'));
    _played = false;
  }
}
