import 'dart:convert';
import 'dart:typed_data';

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/message_media_cache.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('rebuilds reuse parsed album covers until the message or its binding changes', () {
    final cache = MessageMediaCache();
    final items = List.generate(
      9,
      (i) => {
        'id': 'image-$i',
        'name': 'photo.jpg',
        'size': 1024,
        'key': base64Encode(Uint8List(32)),
        'nonce': base64Encode(Uint8List(12)),
        'thumbnail': base64Encode([255, 216, 255, 224, 255, 217]),
      },
    );
    String album(String caption) =>
        albumMarker + jsonEncode({'caption': caption, 'items': items});
    final ids = items.map((item) => item['id']).toList();
    final body = album('original');
    final first = cache.read('m', body, ids).album!;
    for (var i = 0; i < 20; i++) {
      expect(cache.read('m', body, List.of(ids)).album, same(first));
    }
    final edited = cache
        .read('m', album('edited'), ids, cloudMessage: 'room|m')
        .album!;
    expect(edited.caption, 'edited');
    expect(edited.items.first.cacheKey, 'room|m|image-0');
    ids[0] = 'changed';
    expect(cache.read('m', body, ids).album, isNull);
    ids[0] = 'image-0';
    final restored = cache.read('m', body, ids).album!;
    expect(cache.read('m', '消息已撤回', ids), emptyMessageMedia);
    final afterRecall = cache.read('m', body, ids).album!;
    expect(afterRecall, isNot(same(restored)));
    for (var i = 0; i < 80; i++) {
      cache.read('message-$i', body, ids);
    }
    expect(cache.read('m', body, ids).album, isNot(same(afterRecall)));
  });
}
