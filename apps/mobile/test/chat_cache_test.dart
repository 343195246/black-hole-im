import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:black_hole_im/api/chat_cache.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();
  databaseFactory = databaseFactoryFfi;

  test(
    'ban clears cached history and media while keeping the room listed',
    () async {
      FlutterSecureStorage.setMockInitialValues({});
      final directory = await Directory.systemTemp.createTemp('blackhole-ban-');
      final cache = ChatCache(() async => directory, 'https://fixture.test');
      addTearDown(() async {
        await cache.close();
        await directory.delete(recursive: true);
      });
      const room = {'conversation_id': 'room', 'encryption_mode': 'CLOUD'};
      await cache.saveConversations('device', {
        'items': [room],
      }, () => true);
      await cache.saveHistory('device', 'room', {
        'items': [room],
      }, () => true);
      await cache.saveMedia(
        'device',
        'room|msg|file',
        Uint8List(1),
        () => true,
      );
      await cache.sync(
        'device',
        'ban',
        [
          {
            'event': 'conversation.updated',
            'data': {
              'conversation_id': 'room',
              'conversation': {...room, 'banned': true, 'can_send': false},
            },
          },
        ],
        {},
        current: () => true,
      );
      final rows = (await cache.conversations('device'))!['items'] as List;
      expect(rows.single['banned'], true);
      expect(await cache.history('device', 'room'), isNull);
      expect(await cache.media('device', 'room|msg|file'), isNull);
    },
  );

  test(
    'restores cloud history and chunked media and commits recall with cursor',
    () async {
      FlutterSecureStorage.setMockInitialValues({});
      final directory = await Directory.systemTemp.createTemp(
        'blackhole-cache-test-',
      );
      var cache = ChatCache(() async => directory, 'https://fixture.test');
      addTearDown(() async {
        await cache.close();
        await directory.delete(recursive: true);
      });
      const device = 'test-device';
      const conversation = 'conv_fixture';
      const first = {
        'conversation_id': conversation,
        'message_id': 'msg_first',
        'encryption_mode': 'CLOUD',
        'seq': '1',
        'cloud_content': 'private offline history',
      };
      final media = Uint8List(3500000)
        ..[0] = 7
        ..[3499999] = 9;
      const mediaKey = '$conversation|msg_first|attachment';
      await cache.saveSession({'device_id': device});
      await cache.saveHistory(device, conversation, {
        'items': [first],
      }, () => true);
      await cache.saveMedia(device, mediaKey, media, () => true);
      await cache.sync(device, 'one', [], {}, current: () => true);
      await cache.close();
      final file = File(
        '${directory.path}${Platform.pathSeparator}cloud-cache.sqlite',
      );
      expect(
        latin1.decode(await file.readAsBytes()),
        isNot(contains(first['cloud_content'])),
      );
      cache = ChatCache(() async => directory, 'https://fixture.test');

      expect((await cache.session())?['device_id'], device);
      expect((await cache.history(device, conversation))?['items'], [first]);
      expect(await cache.history('other-device', conversation), isNull);
      final bytes = (await cache.media(device, mediaKey))!;
      expect(bytes.length, media.length);
      expect([bytes.first, bytes.last], [7, 9]);
      expect((await cache.checkpoint(device))?['cursor'], 'one');

      await cache.sync(
        device,
        'two',
        [
          {'event': 'message.recall', 'data': first},
        ],
        {},
        current: () => true,
      );
      expect((await cache.checkpoint(device))?['cursor'], 'two');
      final recalled =
          ((await cache.history(device, conversation))?['items'] as List)
              .single;
      expect(recalled['content_state'], 'RECALLED');
      expect(recalled['cloud_content'], isNull);
      expect(await cache.media(device, mediaKey), isNull);
      await cache.clearMedia(device);
      expect(await cache.history(device, conversation), isNotNull);
      await cache.reset(device);
      expect(await cache.history(device, conversation), isNull);
      expect(await cache.checkpoint(device), isNull);
    },
  );
}
