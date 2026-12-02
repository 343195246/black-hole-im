import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'im_api.dart';

class RealtimeUpdate {
  const RealtimeUpdate(this.event, this.data, {this.live = false});
  const RealtimeUpdate.reset() : this('snapshot', const {});

  final String event;
  final JsonObject data;
  final bool live;
}

/// The socket wakes the REST event drain. REST is authoritative for both order
/// and the opaque continuation cursor, so socket/REST races cannot skip events.
class RealtimeSession {
  RealtimeSession(this._api, this._session);

  final ImApi _api;
  final Session _session;
  final _updates = StreamController<RealtimeUpdate>.broadcast(sync: true);
  final _seen = <String>{};
  final _liveMessages = <String>{};
  final _deliveries = <String>{};
  final _historyDeliveries = <String>{};
  final _deliveryRequests = <String, String>{};
  final _random = Random();
  WebSocket? _socket;
  Timer? _reconnect;
  Timer? _authDeadline;
  Timer? _heartbeat;
  Timer? _syncTimer;
  String? _cursor;
  List<JsonObject> _lastEvents = [];
  bool _loadedCheckpoint = false;
  bool _restored = false;
  bool _foreground = false;
  bool _closed = false;
  bool _invalidSession = false;
  bool _connecting = false;
  bool _authenticated = false;
  bool _caughtUp = false;
  int _foregroundEpoch = 0;
  bool _draining = false;
  bool _dirty = false;
  int _attempt = 0;
  int _request = 0;

  Stream<RealtimeUpdate> get updates => _updates.stream;

  void recordHistory(List<JsonObject> items) {
    if (_closed) return;
    for (final row in items) {
      final id = row['message_id'];
      if (id is String &&
          row['receipt_pending'] == true &&
          row['is_own'] == false &&
          row['content_state'] == 'AVAILABLE' &&
          !_deliveries.contains(id)) {
        _historyDeliveries.add(id);
      }
    }
    if (_historyDeliveries.isNotEmpty) _scheduleSync();
  }

  void setForeground(bool value) {
    if (_closed || (value && _invalidSession) || value == _foreground) return;
    _foreground = value;
    _foregroundEpoch++;
    if (!value) {
      _caughtUp = false;
      _reconnect?.cancel();
      _syncTimer?.cancel();
      _syncTimer = null;
      _disconnect();
      return;
    }
    _scheduleSync();
    unawaited(_connect());
  }

  void close() {
    if (_closed) return;
    setForeground(false);
    _closed = true;
    scheduleMicrotask(() => unawaited(_updates.close()));
  }

  Future<void> _connect() async {
    if (!_foreground || _connecting || _socket != null) return;
    _connecting = true;
    try {
      final opening = _api.connectRealtime();
      final socket = await opening.timeout(
        const Duration(seconds: 8),
        onTimeout: () {
          unawaited(
            opening.then((late) => late.close(), onError: (Object _) {}),
          );
          throw TimeoutException('Realtime upgrade timed out');
        },
      );
      if (!_foreground) {
        unawaited(socket.close());
        return;
      }
      _socket = socket;
      socket.listen(
        (value) => _onFrame(socket, value),
        onDone: () => _disconnected(socket),
        onError: (Object _) => _disconnected(socket),
      );
      _authDeadline = Timer(
        const Duration(seconds: 5),
        () => _disconnected(socket),
      );
      socket.add(
        _command(10, _field(1, utf8.encode(_api.realtimeToken(_session)))),
      );
    } on Exception {
      _retryConnection();
    } finally {
      _connecting = false;
    }
  }

  void _onFrame(WebSocket socket, dynamic value) {
    if (!identical(socket, _socket)) return;
    try {
      if (value is! List<int>)
        throw const FormatException('Expected binary frame');
      final frame = _ProtoReader(value);
      int? version;
      int? event;
      String? requestId;
      String? eventId;
      List<int>? body;
      while (!frame.done) {
        final tag = frame.readInt();
        final field = tag >> 3;
        final type = tag & 7;
        if (field == 1 && type == 0) {
          version = frame.readInt();
        } else if (field == 2 && type == 2) {
          requestId = utf8.decode(frame.readBytes());
        } else if (field == 3 && type == 2) {
          eventId = utf8.decode(frame.readBytes());
        } else if (field >= 10 && type == 2) {
          event = field;
          body = frame.readBytes();
        } else {
          frame.skip(type);
        }
      }
      if (version != 1) throw const FormatException('Unexpected version');
      if (event == 10 && body != null) {
        _authenticated = true;
        _attempt = 0;
        _authDeadline?.cancel();
        var interval = 25000;
        final authenticated = _ProtoReader(body);
        while (!authenticated.done) {
          final tag = authenticated.readInt();
          if (tag == 16) {
            interval = authenticated.readInt().clamp(1000, 30000);
          } else {
            authenticated.skip(tag & 7);
          }
        }
        _heartbeat?.cancel();
        _heartbeat = Timer.periodic(Duration(milliseconds: interval), (_) {
          if (identical(socket, _socket)) socket.add(_command(11, const []));
        });
        _scheduleSync();
        _sendDeliveries();
      } else if (event == 28 && _errorCode(body) == 'ACCOUNT_DISABLED') {
        _accountDisabled();
      } else if ((event == 27 || event == 28) &&
          _deliveryRequests.containsKey(requestId)) {
        final messageId = _deliveryRequests.remove(requestId)!;
        if (event == 27 ||
            const {
              'FORBIDDEN',
              'RESOURCE_NOT_FOUND',
            }.contains(_errorCode(body))) {
          _deliveries.remove(messageId);
          _sendDeliveries();
        }
      } else if (_authenticated &&
          event != null &&
          ((event >= 13 && event <= 26) || event == 29)) {
        // The gateway starts its stream at the position captured when this
        // socket authenticated, even if REST is still restoring older pages.
        if (event == 13 && eventId != null) {
          _liveMessages.add(eventId);
          if (_liveMessages.length > 2048)
            _liveMessages.remove(_liveMessages.first);
        }
        _scheduleSync();
      } else if (!_authenticated && event == 28) {
        _disconnected(socket);
      }
    } on FormatException {
      _disconnected(socket);
    }
  }

  List<int> _command(int field, List<int> body, {String? requestId}) => [
    8,
    1,
    ..._field(2, utf8.encode(requestId ?? 'mobile-${++_request}')),
    ..._field(field, body),
  ];

  String? _errorCode(List<int>? body) {
    if (body == null) return null;
    final error = _ProtoReader(body);
    while (!error.done) {
      final tag = error.readInt();
      if (tag == 10) {
        return utf8.decode(error.readBytes());
      }
      error.skip(tag & 7);
    }
    return null;
  }

  void _sendDeliveries() {
    final socket = _socket;
    if (!_authenticated ||
        _restored ||
        _cursor == null ||
        socket?.readyState != WebSocket.open)
      return;
    final inFlight = _deliveryRequests.values.toSet();
    for (final id in _deliveries) {
      if (_deliveryRequests.length >= 10) break;
      if (inFlight.contains(id)) continue;
      final requestId = 'mobile-${++_request}';
      socket!.add(
        _command(13, _field(1, utf8.encode(id)), requestId: requestId),
      );
      _deliveryRequests[requestId] = id;
    }
  }

  void _disconnected(WebSocket socket) {
    if (!identical(socket, _socket)) return;
    if (socket.closeCode == 4403 && socket.closeReason == 'ACCOUNT_DISABLED') {
      _accountDisabled();
      return;
    }
    _disconnect();
    _retryConnection();
  }

  void _accountDisabled() {
    if (_closed || _invalidSession) return;
    _invalidSession = true;
    setForeground(false);
    _api.onAccountDisabled?.call(_session);
  }

  void _disconnect() {
    final socket = _socket;
    _socket = null;
    _authenticated = false;
    _liveMessages.clear();
    _deliveryRequests.clear();
    _authDeadline?.cancel();
    _heartbeat?.cancel();
    if (socket != null) unawaited(socket.close());
  }

  void _retryConnection() {
    if (!_foreground) return;
    _reconnect?.cancel();
    final delay = min(
      30000,
      (500 << min(_attempt++, 6)) + _random.nextInt(250),
    );
    _reconnect = Timer(
      Duration(milliseconds: delay),
      () => unawaited(_connect()),
    );
    _scheduleSync(const Duration(seconds: 15));
  }

  void _scheduleSync([Duration delay = const Duration(milliseconds: 180)]) {
    if (!_foreground || _closed) return;
    if (_draining) {
      if (delay.inSeconds < 1) _dirty = true;
      return;
    }
    if (delay.inSeconds >= 1 && _syncTimer?.isActive == true) return;
    _syncTimer?.cancel();
    _syncTimer = Timer(delay, () {
      _syncTimer = null;
      unawaited(_drain());
    });
  }

  Future<void> _drain() async {
    if (!_foreground || _closed || _draining) return;
    _draining = true;
    final epoch = _foregroundEpoch;
    var retryDelay = const Duration(seconds: 15);
    try {
      if (!_loadedCheckpoint) {
        final checkpoint = await _api.loadSyncCheckpoint(_session);
        if (!_foreground || _closed) return;
        _loadedCheckpoint = true;
        if (checkpoint?['cursor'] case final String cursor
            when cursor.isNotEmpty) {
          _cursor = cursor;
          if (checkpoint?['items'] case final List items) {
            _lastEvents = items.whereType<JsonObject>().toList();
          }
          _restored = true;
          if (checkpoint?['deliveries'] case final List deliveries) {
            _deliveries.addAll(deliveries.whereType<String>());
          }
        }
      }
      if (_cursor == null) await _snapshot();
      if (_foreground &&
          !_closed &&
          _cursor != null &&
          _historyDeliveries.isNotEmpty) {
        final ids = _historyDeliveries.toSet();
        await _api.saveSyncCheckpoint(_session, _cursor!, _lastEvents, {
          ..._deliveries,
          ...ids,
        });
        if (!_foreground || _closed) return;
        _deliveries.addAll(ids);
        _historyDeliveries.removeAll(ids);
        _sendDeliveries();
      }
      while (_foreground && !_closed && _cursor != null) {
        final cursor = _cursor!;
        final page = await _api.syncEvents(_session, cursor);
        if (!_foreground || _closed) return;
        final next = stringField(page, 'next_cursor');
        final hasMore = page['has_more'];
        if (hasMore is! bool || (hasMore && cursor == next)) {
          throw const ImApiError('INVALID_RESPONSE');
        }
        final items = resultItems(page);
        final quietConversations = <String>{};
        final withdrawnMessages = <String>{};
        for (final item in items) {
          stringField(item, 'event_id');
          final event = stringField(item, 'event');
          final data = item['data'];
          if (data is! JsonObject) throw const ImApiError('INVALID_RESPONSE');
          final summary = data['conversation'];
          if (event == 'conversation.updated' &&
              (data['visible'] == false ||
                  summary is JsonObject && summary['muted'] == true) &&
              data['conversation_id'] is String) {
            quietConversations.add(data['conversation_id'] as String);
          }
          if ((event == 'message.recall' || event == 'message.view_deleted') &&
              data['message_id'] is String) {
            withdrawnMessages.add(data['message_id'] as String);
          }
        }
        final historyDeliveries = _historyDeliveries.toList();
        final deliveries = <String>{
          ...historyDeliveries,
          for (final item in items)
            if (item['event'] == 'message.receive' &&
                item['data']['is_own'] == false &&
                item['data']['content_state'] == 'AVAILABLE' &&
                item['data']['receipt_pending'] != false &&
                item['data']['message_id'] is String)
              item['data']['message_id'] as String,
        };
        await _api.saveSyncCheckpoint(_session, next, items, {
          ..._deliveries,
          ...deliveries,
        });
        if (!_foreground || _closed) return;
        _deliveries.addAll(deliveries);
        _historyDeliveries.removeAll(historyDeliveries);
        if (_restored) {
          _restored = false;
          _updates.add(const RealtimeUpdate.reset());
        }
        for (final item in items) {
          if (!_foreground || _closed) return;
          final id = item['event_id'] as String;
          // Once REST has reached the end of the stream in this foreground
          // session, the next append is new even when its WS frame arrives
          // later or the socket is unavailable.
          final hinted = _liveMessages.remove(id);
          final live =
              item['event'] == 'message.receive' &&
              epoch == _foregroundEpoch &&
              (hinted || _caughtUp);
          if (!_seen.add(id)) continue;
          if (_seen.length > 2048) _seen.remove(_seen.first);
          final data = item['data'] as JsonObject;
          _updates.add(
            RealtimeUpdate(
              item['event'] as String,
              data,
              live:
                  live &&
                  !quietConversations.contains(data['conversation_id']) &&
                  !withdrawnMessages.contains(data['message_id']),
            ),
          );
        }
        _cursor = next;
        _lastEvents = items;
        _sendDeliveries();
        if (!hasMore) {
          if (epoch == _foregroundEpoch) _caughtUp = true;
          break;
        }
      }
    } on ImApiError catch (error) {
      _caughtUp = false;
      _liveMessages.clear();
      if (_closed || _invalidSession) return;
      if (error.code == 'ACCOUNT_DISABLED') {
        _accountDisabled();
      } else if (error.status == 401 ||
          error.code == 'DEVICE_REVOKED' ||
          error.code == 'DEVICE_NOT_VERIFIED') {
        _invalidSession = true;
        setForeground(false);
        _updates.add(
          RealtimeUpdate('session.unavailable', {'message': error.message}),
        );
      } else if (error.code == 'CURSOR_EXPIRED') {
        await _api.invalidateCachedHistory(_session);
        if (!_closed && _api.supportsOfflineCache) {
          _updates.add(const RealtimeUpdate.reset());
        }
        _cursor = null;
        _restored = false;
        _dirty = true;
      } else if (error.code == 'SNAPSHOT_EXPIRED') {
        _cursor = null;
        _dirty = false;
        retryDelay = const Duration(seconds: 2);
      } else if (error.retryAfter case final seconds?) {
        retryDelay = Duration(seconds: max(seconds, 15));
        _dirty = false;
      }
    } finally {
      _draining = false;
      if (_dirty) {
        _dirty = false;
        _scheduleSync();
      } else {
        _scheduleSync(retryDelay);
      }
    }
  }

  Future<void> _snapshot() async {
    String? watermark;
    String? token;
    final conversations = <JsonObject>[];
    do {
      final previous = token;
      final page = await _api.syncSnapshot(_session, page: token);
      if (!_foreground || _closed) return;
      for (final item in resultItems(page)) {
        if (item['data'] case final JsonObject row
            when item['type'] == 'CONVERSATION') {
          conversations.add(row);
        }
      }
      final cursor = stringField(page, 'sync_cursor');
      if (watermark != null && cursor != watermark) {
        throw const ImApiError('INVALID_RESPONSE');
      }
      watermark = cursor;
      final next = page['next_page_token'];
      if (next != null && (next is! String || next.isEmpty)) {
        throw const ImApiError('INVALID_RESPONSE');
      }
      token = next as String?;
      if (token != null && previous == token) {
        throw const ImApiError('INVALID_RESPONSE');
      }
    } while (token != null);
    await _api.saveCacheSnapshot(
      _session,
      watermark,
      conversations,
      _deliveries,
    );
    if (!_foreground || _closed) return;
    _seen.clear();
    _updates.add(RealtimeUpdate('snapshot', {'conversations': conversations}));
    _cursor = watermark;
    _lastEvents = [];
  }
}

List<int> _field(int number, List<int> bytes) => [
  ..._varint((number << 3) | 2),
  ..._varint(bytes.length),
  ...bytes,
];

List<int> _varint(int value) {
  final bytes = <int>[];
  while (value > 127) {
    bytes.add((value & 127) | 128);
    value >>= 7;
  }
  return [...bytes, value];
}

class _ProtoReader {
  _ProtoReader(this.bytes) {
    if (bytes.length > 262144) throw const FormatException('Frame too large');
  }

  final List<int> bytes;
  int offset = 0;
  bool get done => offset == bytes.length;

  int readInt() {
    var value = 0;
    for (var shift = 0; shift < 63 && !done; shift += 7) {
      final byte = bytes[offset++];
      value |= (byte & 127) << shift;
      if (byte < 128) return value;
    }
    throw const FormatException('Invalid varint');
  }

  List<int> readBytes() {
    final size = readInt();
    final end = offset + size;
    if (end < offset || end > bytes.length)
      throw const FormatException('Invalid field length');
    final result = bytes.sublist(offset, end);
    offset = end;
    return result;
  }

  void skip(int type) {
    if (type == 0) {
      readInt();
    } else if (type == 2) {
      readBytes();
    } else {
      final size = switch (type) {
        1 => 8,
        5 => 4,
        _ => 0,
      };
      if (size == 0 || offset + size > bytes.length)
        throw const FormatException('Invalid field');
      offset += size;
    }
  }
}
