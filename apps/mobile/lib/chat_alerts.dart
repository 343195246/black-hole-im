import 'dart:async';

import 'package:flutter/services.dart';

import 'api/im_api.dart';
import 'api/realtime.dart';

/// Local to the selected server. The native owner prevents a late stop from a
/// previous server from silencing the newly selected one.
class ChatAlerts {
  ChatAlerts({this.listRooms});
  final Future<JsonObject> Function(String? page)? listRooms;
  static const _channel = MethodChannel('blackhole/alerts');
  static int _nextOwner = 0;
  final _owner = ++_nextOwner;
  final _audibleRooms = <String, bool>{};
  final _waiting = <String, String>{};
  bool _lookingUp = false;
  final _messageGap = Stopwatch();
  ({String id, String tone})? _ring;
  String? _expiredOffer;
  Timer? _repeat;
  Timer? _expiry;
  bool _played = false;

  void remember(JsonObject room) {
    final id = room['conversation_id'];
    if (id is! String) return;
    if (room['muted'] is! bool) return;
    final audible = room['muted'] == false && room['banned'] != true;
    _audibleRooms[id] = audible;
    if (_waiting.remove(id) != null && audible) _message();
  }

  Future<void> _readMissingSettings() async {
    final list = listRooms;
    if (_lookingUp || list == null) return;
    _lookingUp = true;
    try {
      String? page;
      do {
        final result = await list(page);
        if (_waiting.isEmpty) break;
        for (final room in resultItems(result)) {
          if (!_audibleRooms.containsKey(room['conversation_id']))
            remember(room);
        }
        final next = result['next_page_token'];
        if (next is! String || next == page) break;
        page = next;
      } while (_waiting.isNotEmpty);
    } on ImApiError {
      // Wait for the next message if this server is no longer reachable.
    } finally {
      _waiting.clear();
      _lookingUp = false;
    }
  }

  void update(RealtimeUpdate update, {required bool audible}) {
    final data = update.data;
    if (update.event == 'snapshot' && data['conversations'] is List) {
      _audibleRooms.clear();
      (data['conversations'] as List).whereType<JsonObject>().forEach(remember);
    }
    if (update.event == 'conversation.updated') {
      if (data['visible'] == false) {
        if (data['conversation_id'] case final String id) {
          _audibleRooms[id] = false;
          _waiting.remove(id);
        }
      } else if (data['conversation'] case final JsonObject room) {
        remember(room);
      } else if (data['visible'] == true) {
        _audibleRooms.remove(data['conversation_id']);
      }
    }
    if (update.event == 'message.recall' ||
        update.event == 'message.view_deleted') {
      if (_waiting[data['conversation_id']] == data['message_id']) {
        _waiting.remove(data['conversation_id']);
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
    if (conversation is! String) return;
    if (_audibleRooms[conversation] == true) {
      _message();
    } else if (!_audibleRooms.containsKey(conversation) &&
        listRooms != null &&
        data['message_id'] is String) {
      _waiting[conversation] = data['message_id'] as String;
      unawaited(_readMissingSettings());
    }
  }

  void _message() {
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

  void ringing(JsonObject? call, {DateTime? serverTime}) {
    final id = call?['id'];
    if (id is! String ||
        call?['state'] != 'RINGING' ||
        call?['direction'] != 'INCOMING' ||
        call?['muted'] == true) {
      if (_ring != null || call != null) stop();
      return;
    }
    if (_expiredOffer == id) return;
    final deadline = DateTime.tryParse(call?['deadline_at'] as String? ?? '');
    const maxDuration = Duration(seconds: 35);
    final remaining =
        deadline?.difference(serverTime ?? DateTime.now()) ?? maxDuration;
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
    _expiry = Timer(remaining < maxDuration ? remaining : maxDuration, () {
      _expiredOffer = id;
      stop();
    });
  }

  void stop() {
    _waiting.clear();
    _ring = null;
    _repeat?.cancel();
    _expiry?.cancel();
    if (_played) unawaited(_command('stop'));
    _played = false;
  }
}
