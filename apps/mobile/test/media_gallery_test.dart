import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/api/fixture_video_source.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/attachment_message.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:video_player/video_player.dart' show VideoProgressIndicator;
import 'package:video_player_platform_interface/video_player_platform_interface.dart';

final _image = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAcAAAAECAIAAADNpLIqAAAAEUlEQVR4nGPYohuMiRgoFgUA1X8hsVQ1DHUAAAAASUVORK5CYII=',
);

class _Source implements FixtureVideoSource {
  bool closed = false;
  @override
  Uri get url => Uri.parse('https://example.invalid/video');
  @override
  Future<void> close() async => closed = true;
}

class _GalleryApi extends ImApi {
  _GalleryApi()
    : super(baseUri: Uri.parse('https://example.invalid'), allowFixture: false);
  final calls = <String>[];
  bool failOnce = true;
  final delayed = Completer<Uint8List>();
  final delayedVideo = Completer<FixtureVideoSource>();
  final video = _Source();
  @override
  Future<FixtureVideoSource> openFixtureVideo(
    Session session,
    FixtureAttachment item,
  ) async {
    calls.add(item.id);
    if (item.id == 'late-clip') return delayedVideo.future;
    return video;
  }

  @override
  Future<Uint8List> downloadFixtureAttachment(
    Session session,
    FixtureAttachment item, {
    AttachmentProgress? onProgress,
    HttpClient? transport,
    bool export = false,
  }) async {
    calls.add(item.id);
    if (item.id == 'delayed') return delayed.future;
    if (item.id == 'retry' && failOnce) {
      failOnce = false;
      throw const ImApiError('ATTACHMENT_NOT_READY');
    }
    return _image;
  }
}

class _Player extends VideoPlayerPlatform {
  bool released = false;
  bool playing = false;
  Duration position = Duration.zero;
  final events = StreamController<VideoEvent>();
  @override
  Future<void> init() async {}
  @override
  Future<int> createWithOptions(VideoCreationOptions options) async => 1;
  @override
  Stream<VideoEvent> videoEventsFor(int playerId) {
    events.add(
      VideoEvent(
        eventType: VideoEventType.initialized,
        duration: const Duration(seconds: 20),
        size: const Size(200, 100),
      ),
    );
    return events.stream;
  }

  @override
  Future<void> dispose(int playerId) async => released = true;
  @override
  Future<void> play(int playerId) async => playing = true;
  @override
  Future<void> pause(int playerId) async => playing = false;
  @override
  Future<void> setLooping(int playerId, bool looping) async {}
  @override
  Future<void> setVolume(int playerId, double volume) async {}
  @override
  Future<void> setPlaybackSpeed(int playerId, double speed) async {}
  @override
  Future<void> setPreventsDisplaySleepDuringVideoPlayback(
    int playerId,
    bool prevents,
  ) async {}
  @override
  Future<void> seekTo(int playerId, Duration target) async => position = target;
  @override
  Future<Duration> getPosition(int playerId) async => position;
  @override
  Widget buildView(int playerId) => const ColoredBox(color: Colors.black);
}

MediaGalleryItem _entry(
  String id, {
  bool video = false,
  bool download = true,
}) => (
  attachment: FixtureAttachment(
    id,
    video ? '$id.mp4' : '$id.png',
    9 * 1000 * 1000,
    video ? 'video/mp4' : 'image/png',
    [],
    [],
    chunkedVideo: video,
  ),
  allowDownload: download,
);

Future<void> _open(
  WidgetTester tester,
  _GalleryApi api,
  List<MediaGalleryItem> items,
  int index,
) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Builder(
        builder: (context) => Scaffold(
          body: TextButton(
            onPressed: () => showMediaGallery(
              context,
              items: items,
              initialIndex: index,
              api: api,
              session: const Session('token', 'device', DeviceStatus.active),
            ),
            child: const Text('打开'),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('打开'));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 350));
  await tester.pump();
  await tester.pump();
}

Future<void> _swipe(WidgetTester tester, double dx) async {
  await tester.dragFrom(tester.getCenter(find.byType(PageView)), Offset(dx, 0));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 220));
  await tester.pump();
  await tester.pump();
}

void main() {
  testWidgets(
    'a stalled video opens no player after swiping to the next image',
    (tester) async {
      final api = _GalleryApi();
      addTearDown(api.close);
      await _open(tester, api, [
        _entry('late-clip', video: true),
        _entry('after'),
      ], 0);
      expect(api.calls, ['late-clip']);
      await _swipe(tester, -200);
      expect(find.text('after.png'), findsOneWidget);
      api.delayedVideo.complete(api.video);
      await tester.pumpAndSettle();
      expect(api.video.closed, isTrue);
      expect(find.byType(InteractiveViewer), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'failed or pending image can retry or page on, and a late response cannot replace the current page',
    (tester) async {
      final api = _GalleryApi();
      addTearDown(api.close);
      await _open(tester, api, [
        _entry('first'),
        _entry('retry', download: false),
        _entry('delayed'),
      ], 1);
      expect(find.text('2 / 3'), findsOneWidget);
      expect(find.text('重新加载'), findsOneWidget);
      expect(find.byTooltip('保存媒体'), findsNothing);
      expect(api.calls, ['retry']);
      await tester.tap(find.text('重新加载'));
      await tester.pumpAndSettle();
      final image = find.byType(InteractiveViewer);
      expect(image, findsOneWidget);
      final transform = tester
          .widget<InteractiveViewer>(image)
          .transformationController!;
      final center = tester.getCenter(image);
      final a = await tester.startGesture(center - const Offset(30, 0));
      final b = await tester.startGesture(center + const Offset(30, 0));
      await a.moveBy(const Offset(-65, 0));
      await b.moveBy(const Offset(65, 0));
      await a.up();
      await b.up();
      await tester.pumpAndSettle();
      expect(transform.value.getMaxScaleOnAxis(), greaterThan(1));
      await _swipe(tester, -180);
      expect(find.text('retry.png'), findsOneWidget);
      transform.value = transform.value.clone()..setIdentity();
      await _swipe(tester, -180);
      expect(find.text('delayed.png'), findsOneWidget);
      await _swipe(tester, -180);
      expect(find.text('3 / 3'), findsOneWidget);
      await _swipe(tester, 180);
      api.delayed.complete(_image);
      await tester.pumpAndSettle();
      expect(find.text('2 / 3'), findsOneWidget);
      await _swipe(tester, 180);
      expect(find.byTooltip('保存媒体'), findsOneWidget);
      expect(find.text('first.png'), findsOneWidget);
      await tester.drag(find.byType(InteractiveViewer), const Offset(0, 130));
      await tester.pumpAndSettle();
      expect(find.text('打开'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'video scrubbing stays on the same page and paging away releases the player and source',
    (tester) async {
      final previous = VideoPlayerPlatform.instance;
      final player = _Player();
      VideoPlayerPlatform.instance = player;
      addTearDown(() => VideoPlayerPlatform.instance = previous);
      final api = _GalleryApi();
      addTearDown(api.close);
      await _open(tester, api, [
        _entry('clip', video: true, download: false),
        _entry('after'),
      ], 0);
      expect(player.playing, isTrue);
      expect(find.byTooltip('保存媒体'), findsNothing);
      await tester.drag(
        find.byType(VideoProgressIndicator),
        const Offset(140, 0),
      );
      await tester.pump();
      expect(player.position, greaterThan(Duration.zero));
      expect(find.text('clip.mp4'), findsOneWidget);
      expect(player.released, isFalse);
      await _swipe(tester, -190);
      await tester.pumpAndSettle();
      expect(find.text('after.png'), findsOneWidget);
      // video_player disposes its platform event stream asynchronously outside
      // the widget test clock.
      for (var frame = 0; frame < 5 && !api.video.closed; frame++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 5)),
        );
        await tester.pump();
      }
      expect(player.released, isTrue);
      expect(api.video.closed, isTrue);
      expect(api.calls, ['clip', 'after']);
      expect(tester.takeException(), isNull);
    },
  );
}
