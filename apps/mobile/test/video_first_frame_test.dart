import 'package:black_hole_im/video_first_frame.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('blackhole/video-poster');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  tearDown(() => messenger.setMockMethodCallHandler(channel, null));

  test('extracts a gallery JPEG from this playback file or its bounded loopback probe', () async {
    final calls = <MethodCall>[];
    final jpeg = Uint8List(12000)
      ..setRange(0, 2, [0xff, 0xd8])
      ..setRange(11998, 12000, [0xff, 0xd9]);
    messenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      return jpeg;
    });
    final file = Uri.file('/tmp/black hole/video.mov');
    expect(await loadVideoFirstFrame(file), jpeg);
    final stream = Uri.parse('http://127.0.0.1:49152/session-token');
    expect(await loadVideoFirstFrame(stream), jpeg);
    expect(calls.map((c) => c.method), [
      'galleryFirstFrame',
      'galleryFirstFrame',
    ]);
    expect(calls.map((c) => c.arguments), [
      file.toString(),
      '$stream/first-frame',
    ]);
    for (final source in [
      'https://node.example/video',
      'file://remote/video',
      '$stream?export=1',
      '$stream/other',
    ]) {
      expect(await loadVideoFirstFrame(Uri.parse(source)), isNull);
    }
    expect(calls, hasLength(2));
  });

  test(
    'unavailable, truncated or oversized native frames defer to the player',
    () async {
      final source = Uri.file('/tmp/video.mp4');
      expect(await loadVideoFirstFrame(source), isNull);
      for (final result in [
        Uint8List.fromList([0xff, 0xd8, 1, 2]),
        Uint8List(maxFirstFrameBytes + 1)
          ..setRange(0, 2, [0xff, 0xd8])
          ..setRange(maxFirstFrameBytes - 1, maxFirstFrameBytes + 1, [
            0xff,
            0xd9,
          ]),
      ]) {
        messenger.setMockMethodCallHandler(channel, (call) async => result);
        expect(await loadVideoFirstFrame(source), isNull);
      }
      messenger.setMockMethodCallHandler(
        channel,
        (call) async => throw PlatformException(code: 'SOURCE_CLOSED'),
      );
      expect(await loadVideoFirstFrame(source), isNull);
    },
  );
}
