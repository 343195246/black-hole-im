import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:black_hole_mls/black_hole_mls.dart';

// The parent process owns transport and credentials. Only the authenticated
// Electron main process can write this subprocess's anonymous pipe.
Future<void> main() async {
  MlsClient? client;
  final calls = <int, Completer<Json>>{};
  var seq = 0;
  void emit(Json value) => stdout.writeln(jsonEncode(value));
  Future<Json> http(String method, String path, Json? body) {
    final id = ++seq;
    final pending = Completer<Json>();
    calls[id] = pending;
    emit({'http': id, 'method': method, 'path': path, 'body': body});
    return pending.future
        .timeout(const Duration(seconds: 45))
        .whenComplete(() => calls.remove(id));
  }

  Future<dynamic> dispatch(Json input) async {
    final room = input['conversationId'] as String? ?? '';
    if (input['op'] == 'open') {
      if (client != null) throw const MlsException('MLS_INVALID');
      client = await MlsClient.open(
        instanceId: input['instanceId'],
        userId: input['userId'],
        deviceId: input['deviceId'],
        signingSeed: base64Decode(input['signingSeed']),
        signingPublicKey: base64Decode(input['signingPublicKey']),
        storageKey: base64Decode(input['storageKey']),
        directory: input['directory'],
        libraryPath: input['libraryPath'],
        request: http,
      );
      return null;
    }
    final c = client;
    if (c == null) throw const MlsException('MLS_STORAGE');
    switch (input['op']) {
      case 'replenish':
        await c.replenish();
        return null;
      case 'unverified':
        return (await c.unverified(room)).map((p) => p.toJson()).toList();
      case 'trust':
        await c.trust(
          room,
          (input['reviewed'] as List).map((m) => MlsPeer.fromJson(m)).toList(),
        );
        return null;
      case 'prepare':
        await c.prepare(room);
        return null;
      case 'sendText':
        return c.sendText(
          room,
          input['message'],
          input['clientId'],
          attachmentIds: (input['attachmentIds'] as List? ?? []).cast<String>(),
        );
      case 'readText':
        return c.readText(room, input['message']);
      case 'close':
        await c.close();
        client = null;
        return null;
      default:
        throw const MlsException('MLS_INVALID');
    }
  }

  var tail = Future<void>.value();
  await for (final line
      in stdin.transform(utf8.decoder).transform(const LineSplitter())) {
    final req = jsonDecode(line) as Json;
    if (req['http'] is int) {
      final c = calls.remove(req['http']);
      if (c != null) {
        if (req['ok'] == true) {
          c.complete(req['value'] as Json);
        } else {
          c.completeError(MlsException(req['error'] as String? ?? 'NETWORK'));
        }
      }
    } else {
      tail = tail.then((_) async {
        try {
          emit({'id': req['id'], 'ok': true, 'value': await dispatch(req)});
        } catch (e) {
          emit({
            'id': req['id'],
            'ok': false,
            'error': e is MlsException ? e.code : 'MLS_INVALID',
          });
        }
      });
    }
  }
  for (final pending in calls.values) {
    pending.completeError(const MlsException('NETWORK'));
  }
  await tail;
  await client?.close();
  exit(0);
}
