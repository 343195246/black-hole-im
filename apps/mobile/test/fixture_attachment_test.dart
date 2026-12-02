import 'dart:convert';
import 'dart:typed_data';

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('album order, thumbnails and keys survive MLS ID sorting; malformed collections are rejected', () async {
    final jpg = Uint8List.fromList([255, 216, 255, 224, 255, 217]);
    final photo = await sealFixtureAttachment(
      Uint8List.fromList([7]),
      'photo.png',
      poster: jpg,
    );
    final video = await sealFixtureAttachment(
      Uint8List.fromList([2, 3]),
      'clip.mp4',
      poster: jpg,
    );
    final rows = [
      {'id': 'z', ...photo.metadata},
      {'id': 'a', ...video.metadata},
    ];
    String body(List<dynamic> entries, [String caption = '说明']) =>
        albumMarker + jsonEncode({'caption': caption, 'items': entries});
    final album = MediaAlbum.parse(body(rows), [
      'a',
      'z',
    ], cloudMessage: 'room|message')!;
    expect(album.caption, '说明');
    expect(album.items.map((item) => item.id), ['z', 'a']);
    expect(album.items.map((item) => item.cacheKey), [
      'room|message|z',
      'room|message|a',
    ]);
    expect(album.items.every((item) => item.poster != null), isTrue);
    expect(await album.items.first.open(photo.bytes), [7]);
    expect(await album.items.last.open(video.bytes), [2, 3]);
    expect(MediaAlbum.parse(body(rows), ['z', 'z']), isNull);
    expect(MediaAlbum.parse(body(rows), ['z']), isNull);
    expect(
      MediaAlbum.parse(body([rows.first, rows.first]), ['a', 'z']),
      isNull,
    );
    expect(
      MediaAlbum.parse(
        body([
          {...rows.first, 'name': 'file.zip'},
        ]),
        ['z'],
      ),
      isNull,
    );
    expect(
      MediaAlbum.parse(body(rows, 'a' * (maxAlbumCaption + 1)), ['a', 'z']),
      isNull,
    );
    expect(MediaAlbum.parse(body([]), []), isNull);
    final nine = List.generate(9, (i) => {...rows.first, 'id': 'item$i'});
    expect(
      MediaAlbum.parse(body(nine), nine.map((r) => r['id']).toList())!.items,
      hasLength(9),
    );
    final ten = [
      ...nine,
      {...rows.last, 'id': 'tenth'},
    ];
    expect(
      MediaAlbum.parse(body(ten), ten.map((r) => r['id']).toList()),
      isNull,
    );
  });
  test(
    'opens the same attachment format as Electron and rejects tampering',
    () async {
      final descriptor =
          attachmentMarker +
          jsonEncode({
            'id': 'att_fixture',
            'name': 'fixture.txt',
            'size': 7,
            'type': null,
            'key': base64Encode(Uint8List(32)),
            'nonce': base64Encode(Uint8List(12)),
          });
      final media = FixtureAttachment.fromPayload(descriptor, ['att_fixture'])!;
      final bytes = base64Decode('qM44STgSDn4i9KY29W29P7VM6WhUhmA=');
      expect(utf8.decode(await media.open(bytes)), 'fixture');
      bytes[0] ^= 1;
      await expectLater(
        media.open(bytes),
        throwsA(isA<SecretBoxAuthenticationError>()),
      );
      expect(FixtureAttachment.fromPayload(descriptor, ['other']), isNull);
    },
  );

  test(
    'large images and video chunks authenticate on a media worker',
    () async {
      final plain = Uint8List(videoChunkSize + 19)..last = 42;
      for (final name in ['image.jpg', 'clip.mp4']) {
        final sealed = await sealFixtureAttachment(plain, name);
        final item = FixtureAttachment.fromMetadata({
          'id': 'test',
          ...sealed.metadata,
        })!;
        expect(await item.open(sealed.bytes), plain);
        if (item.chunkedVideo) {
          final chunk = Uint8List.sublistView(
            sealed.bytes,
            0,
            videoChunkSize + attachmentTagSize,
          );
          expect(
            await item.openVideoChunk(chunk, 0),
            Uint8List.sublistView(plain, 0, videoChunkSize),
          );
          await expectLater(
            item.openVideoChunk(chunk, 1),
            throwsA(isA<SecretBoxAuthenticationError>()),
          );
        }
        sealed.bytes[0] ^= 1;
        await expectLater(
          item.open(sealed.bytes),
          throwsA(isA<SecretBoxAuthenticationError>()),
        );
      }
    },
  );

  test('new images carry a preview type and can be decrypted', () async {
    final contents = Uint8List.fromList([1, 2, 3]);
    final sealed = await sealFixtureAttachment(contents, 'example.png');
    final descriptor =
        attachmentMarker +
        jsonEncode({...sealed.metadata, 'id': 'att_fixture'});
    final media = FixtureAttachment.fromPayload(descriptor, ['att_fixture'])!;
    expect(media.canPreview, isTrue);
    expect(await media.open(sealed.bytes), contents);
  });

  test('a bound voice note keeps its WAV bytes and duration', () async {
    final wav = Uint8List(16044);
    ByteData.sublistView(wav)
      ..setUint32(0, 0x52494646)
      ..setUint32(4, wav.length - 8, Endian.little)
      ..setUint32(8, 0x57415645)
      ..setUint32(12, 0x666d7420)
      ..setUint32(16, 16, Endian.little)
      ..setUint16(20, 1, Endian.little)
      ..setUint16(34, 16, Endian.little)
      ..setUint32(36, 0x64617461)
      ..setUint32(40, wav.length - 44, Endian.little)
      ..setInt16(8044, -12000, Endian.little);
    final sealed = await sealFixtureAttachment(
      wav,
      '语音.wav',
      voiceDurationMs: 500,
    );
    final metadata = {...sealed.metadata, 'id': 'att_voice'};
    FixtureAttachment? parse(Map<String, Object?> fields) =>
        FixtureAttachment.fromPayload(attachmentMarker + jsonEncode(fields), [
          'att_voice',
        ]);
    final voice = parse(metadata)!;
    expect(voice.type, 'audio/wav');
    expect(voice.voiceDurationMs, 500);
    expect(await voice.open(sealed.bytes), wav);
    expect(voice.waveform, List<int>.filled(32, 0)..[16] = 31);
    expect(
      parse({
        ...metadata,
        'voice_waveform': [999],
      })!.waveform,
      isNull,
    );
    expect(
      parse({...metadata}..remove('voice_waveform'))!.voiceDurationMs,
      500,
    );
    expect(
      parse({...metadata, 'voice_duration_ms': 120001})!.voiceDurationMs,
      isNull,
    );
    expect(
      parse({...metadata, 'name': 'document.txt'})!.voiceDurationMs,
      isNull,
    );
  });

  test('video preparation carries an optional bounded poster', () async {
    final video = Uint8List.fromList([1, 2, 3]);
    final jpeg = Uint8List.fromList([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
    final result = await sealFixtureAttachment(video, 'clip.mp4', poster: jpeg);
    expect(result.metadata['poster'], base64Encode(jpeg));
    final old = await sealFixtureAttachment(video, 'clip.mp4');
    expect(old.metadata.containsKey('poster'), isFalse);
    final invalid = await sealFixtureAttachment(
      video,
      'clip.mp4',
      poster: Uint8List(maxVideoPosterSize + 1),
    );
    expect(invalid.metadata.containsKey('poster'), isFalse);
  });
}
