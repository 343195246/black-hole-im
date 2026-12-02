import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/api/realtime.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test(
    'disabled WebSocket close stops retries and identifies only its session',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      var connections = 0;
      server.listen((request) async {
        if (request.uri.path == '/v1/ws') {
          connections++;
          final socket = await WebSocketTransformer.upgrade(request);
          socket.listen((_) => socket.close(4403, 'ACCOUNT_DISABLED'));
        } else {
          request.response.headers.contentType = ContentType.json;
          request.response.write(
            '{"data":{"items":[],"sync_cursor":"start","has_more":false}}',
          );
          await request.response.close();
        }
      });
      final api = ImApi(
        baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
        allowFixture: true,
      );
      const session = Session('token', 'device', DeviceStatus.active);
      final realtime = RealtimeSession(api, session);
      final stop = Completer<Session>();
      api.onAccountDisabled = stop.complete;
      try {
        realtime.setForeground(true);
        expect(
          await stop.future.timeout(const Duration(seconds: 5)),
          same(session),
        );
        realtime.setForeground(true);
        await Future<void>.delayed(const Duration(milliseconds: 1100));
        expect(connections, 1);
      } finally {
        realtime.close();
        api.close();
        await server.close(force: true);
      }
    },
  );

  test('authenticates the socket and restores a paginated snapshot after reconnect', () async {
    final directory = await Directory.systemTemp.createTemp(
      'blackhole-sync-test-',
    );
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final sockets = <WebSocket>[];
    final authFrames = <List<int>>[];
    final historyReceipts = <WebSocket>[];
    final historyReported = Completer<void>();
    final historyReplayed = Completer<void>();
    final historyId = utf8.encode('history-message');
    final cursors = <String>[];
    final pages = <String?>[];
    final received = <String>[];
    final liveMessages = <String>[];
    final first = Completer<void>();
    final second = Completer<void>();
    final callReceived = Completer<void>();
    var callPending = false;
    var expiration = false;
    var recovered = false;
    server.listen((request) async {
      if (request.uri.path == '/v1/ws') {
        final socket = await WebSocketTransformer.upgrade(request);
        sockets.add(socket);
        socket.listen((value) {
          final frame = value as List<int>;
          if (frame.length >= historyId.length &&
              utf8.decode(
                    frame.sublist(frame.length - historyId.length),
                    allowMalformed: true,
                  ) ==
                  'history-message') {
            historyReceipts.add(socket);
            if (!historyReported.isCompleted) historyReported.complete();
            if (sockets.indexOf(socket) == 2 && !historyReplayed.isCompleted)
              historyReplayed.complete();
            return;
          }
          if (frame.length < 2 ||
              frame.sublist(frame.length - 2).join(',') == '90,0')
            return;
          authFrames.add(frame);
          socket.add([8, 1, 82, 3, 16, 232, 7]);
          socket.add([8, 1, 210, 1, 0]);
        });
        return;
      }
      final query = request.uri.queryParameters;
      final response = request.response;
      response.headers.contentType = ContentType.json;
      Object payload;
      if (request.uri.path == '/v1/sync/snapshot') {
        final token = query['page_token'];
        pages.add(token);
        payload = {
          'data': {
            'items': [
              {
                'type': 'CONTACT',
                'data': {'user_id': 'usr_1'},
              },
            ],
            'sync_cursor': recovered ? 'fresh' : 'start',
            'next_page_token': token == null && !recovered ? 'next' : null,
          },
        };
      } else {
        final cursor = query['cursor']!;
        cursors.add(cursor);
        if (expiration && !recovered && cursor == 'caught_up') {
          recovered = true;
          response.statusCode = 410;
          payload = {
            'error': {'code': 'CURSOR_EXPIRED'},
          };
        } else {
          final items = cursor == 'start'
              ? [
                  {
                    'event_id': 'event_1',
                    'event': 'message.receive',
                    'data': {'message_id': 'msg_1'},
                  },
                  {
                    'event_id': 'event_1',
                    'event': 'message.receive',
                    'data': {'message_id': 'msg_1'},
                  },
                ]
              : cursor == 'fresh'
              ? [
                  {
                    'event_id': 'event_2',
                    'event': 'message.view_deleted',
                    'data': {'message_id': 'msg_2'},
                  },
                ]
              : cursor == 'caught_up' && callPending
              ? [
                  {
                    'event_id': 'call_event',
                    'event': 'call.updated',
                    'data': {'call_id': 'call_test'},
                  },
                  {
                    'event_id': 'live-id',
                    'event': 'message.receive',
                    'data': {'message_id': 'live-message'},
                  },
                  {
                    'event_id': 'rest-first',
                    'event': 'message.receive',
                    'data': {'message_id': 'rest-first-message'},
                  },
                  {
                    'event_id': 'recall-id',
                    'event': 'message.receive',
                    'data': {'message_id': 'gone'},
                  },
                  {
                    'event_id': 'muted-id',
                    'event': 'message.receive',
                    'data': {
                      'message_id': 'quiet',
                      'conversation_id': 'muted-room',
                    },
                  },
                  {
                    'event_id': 'gone',
                    'event': 'message.recall',
                    'data': {'message_id': 'gone'},
                  },
                  {
                    'event_id': 'set-mute',
                    'event': 'conversation.updated',
                    'data': {
                      'conversation_id': 'muted-room',
                      'conversation': {'muted': true},
                    },
                  },
                ]
              : [];
          callPending = false;
          payload = {
            'data': {
              'items': items,
              'next_cursor': cursor == 'fresh'
                  ? 'final'
                  : cursor == 'start'
                  ? 'caught_up'
                  : cursor,
              'has_more': false,
            },
          };
        }
      }
      response.write(jsonEncode(payload));
      await response.close();
    });
    final api = ImApi(
      baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
      allowFixture: true,
      localState: () async => directory,
    );
    final realtime = RealtimeSession(
      api,
      const Session('sample-token', 'device', DeviceStatus.active),
    );
    final subscription = realtime.updates.listen((update) {
      received.add(update.event);
      if (update.live) liveMessages.add(update.data['message_id'] as String);
      if (update.event == 'message.receive' && !first.isCompleted)
        first.complete();
      if (update.event == 'message.view_deleted') second.complete();
      if (update.event == 'call.updated') callReceived.complete();
    });
    try {
      realtime.setForeground(true);
      await first.future.timeout(const Duration(seconds: 5));
      expect(sockets, hasLength(1));
      expect(
        utf8.decode(authFrames.single.sublist(authFrames.single.length - 12)),
        'sample-token',
      );
      expect(received, ['snapshot', 'message.receive']);
      final row = {
        'message_id': 'history-message',
        'receipt_pending': true,
        'is_own': false,
        'content_state': 'AVAILABLE',
      };
      realtime.recordHistory([row, row]);
      await historyReported.future.timeout(const Duration(seconds: 5));
      final persisted = await api.loadSyncCheckpoint(
        const Session('sample-token', 'device', DeviceStatus.active),
      );
      expect(persisted?['deliveries'], ['history-message']);
      callPending = true;
      // One new message already appears in REST before any matching socket hint.
      for (final id in ['live-id', 'recall-id', 'muted-id']) {
        sockets.first.add([8, 1, 26, id.length, ...utf8.encode(id), 106, 0]);
      }
      sockets.first.add([
        8,
        1,
        234,
        1,
        0,
      ]); // ServerFrame.call_updated (field 29).
      await callReceived.future.timeout(const Duration(seconds: 5));
      expiration = true;
      await sockets.first.close(WebSocketStatus.goingAway);
      await second.future.timeout(const Duration(seconds: 5));
      expect(sockets, hasLength(2));
      expect(pages, [null, 'next', null]);
      expect(cursors, containsAllInOrder(['start', 'caught_up', 'fresh']));
      expect(received, [
        'snapshot',
        'message.receive',
        'call.updated',
        'message.receive',
        'message.receive',
        'message.receive',
        'message.receive',
        'message.recall',
        'conversation.updated',
        'snapshot',
        'message.view_deleted',
      ]);
      expect(liveMessages, ['live-message', 'rest-first-message']);
      realtime.close();
      cursors.clear();
      final restarted = RealtimeSession(
        api,
        const Session('sample-token', 'device', DeviceStatus.active),
      );
      final restored = restarted.updates.firstWhere(
        (update) => update.event == 'snapshot',
      );
      try {
        restarted.setForeground(true);
        await restored.timeout(const Duration(seconds: 5));
        await historyReplayed.future.timeout(const Duration(seconds: 5));
        expect(
          historyReceipts.where((socket) => socket == sockets.first),
          hasLength(1),
        );
        expect(cursors.first, 'final');
        expect(pages, [null, 'next', null]);
      } finally {
        restarted.close();
      }
    } finally {
      realtime.close();
      await subscription.cancel();
      api.close();
      await server.close(force: true);
      await directory.delete(recursive: true);
    }
  });
}
