import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/api/fixture_video_source.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/attachment_message.dart';
import 'package:flutter/services.dart' show PlatformException;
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
  _GalleryApi({this.retryFailures = 1})
    : super(baseUri: Uri.parse('https://example.invalid'), allowFixture: false);
  final calls = <String>[];
  final evicted = <String>[];
  int retryFailures;
  final delayed = Completer<Uint8List>();
  final delayedVideo = Completer<FixtureVideoSource>();
  final sources = <_Source>[];
  _Source get video => sources.last;
  @override
  Future<void> removeCachedAttachment(
    Session session,
    FixtureAttachment item,
  ) async {
    evicted.add(item.id);
  }

  @override
  Future<FixtureVideoSource> openFixtureVideo(
    Session session,
    FixtureAttachment item,
  ) async {
    calls.add(item.id);
    sources.add(_Source());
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
    if (item.id == 'retry' && retryFailures > 0) {
      retryFailures--;
      throw const ImApiError('ATTACHMENT_NOT_READY');
    }
    if (item.id == 'corrupt' && !evicted.contains(item.id)) {
      return Uint8List.fromList([0, 1, 2, 3]);
    }
    return _image;
  }
}

class _Player extends VideoPlayerPlatform {
  _Player({this.failFirstPlay = false});
  bool failFirstPlay;
  bool released = false;
  bool playing = false;
  Duration position = Duration.zero;
  int playersCreated = 0;
  @override
  Future<void> init() async {}
  @override
  Future<int> createWithOptions(VideoCreationOptions options) async =>
      ++playersCreated;
  @override
  Stream<VideoEvent> videoEventsFor(int playerId) {
    return Stream.value(
      VideoEvent(
        eventType: VideoEventType.initialized,
        duration: const Duration(seconds: 20),
        size: const Size(200, 100),
      ),
    );
  }

  @override
  Future<void> dispose(int playerId) async => released = true;
  @override
  Future<void> play(int playerId) async {
    if (failFirstPlay) {
      failFirstPlay = false;
      throw PlatformException(code: 'PLAYBACK_FAILED');
    }
    playing = true;
  }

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
    cacheKey: 'conversation|message|$id',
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

Future<void> _pumpUntil(WidgetTester tester, bool Function() ready) async {
  // The image codec and the video player's event-stream disposal run outside
  // the widget test's virtual clock.
  for (var frame = 0; frame < 40 && !ready(); frame++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 5)),
    );
    await tester.pump(const Duration(milliseconds: 16));
  }
}

void _expectFailure(String file) {
  expect(find.text(file).hitTestable(), findsOneWidget);
  expect(find.text('2 / 3').hitTestable(), findsOneWidget);
  expect(find.text('加载失败').hitTestable(), findsOneWidget);
  expect(find.text('重试').hitTestable(), findsOneWidget);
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
    'failed retries stay on the same image until a successful retry restores paging and zoom',
    (tester) async {
      final api = _GalleryApi(retryFailures: 2);
      addTearDown(api.close);
      await _open(tester, api, [
        _entry('first'),
        _entry('retry', download: false),
        _entry('delayed'),
      ], 1);
      await _swipe(tester, 180);
      _expectFailure('retry.png');
      expect(find.byTooltip('保存媒体'), findsNothing);
      expect(api.calls, ['retry']);
      final retry = find.text('重试').hitTestable();
      await tester.drag(retry, const Offset(160, 0));
      await tester.pumpAndSettle();
      _expectFailure('retry.png');
      expect(api.calls, ['retry']);
      final tap = await tester.startGesture(tester.getCenter(retry));
      await tap.moveBy(const Offset(4, 2));
      await tap.up();
      await tester.pumpAndSettle();
      _expectFailure('retry.png');
      expect(api.calls, ['retry', 'retry']);
      await tester.tap(retry);
      await tester.pumpAndSettle();
      expect(api.calls, ['retry', 'retry', 'retry']);
      expect(api.evicted, isEmpty);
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
    'an undecodable original can retry without leaving its album position',
    (tester) async {
      final api = _GalleryApi();
      addTearDown(api.close);
      await _open(tester, api, [
        _entry('first'),
        _entry('corrupt'),
        _entry('after'),
      ], 1);
      final retry = find.text('重试').hitTestable();
      await _pumpUntil(tester, () => retry.evaluate().isNotEmpty);
      _expectFailure('corrupt.png');
      await _swipe(tester, 190);
      _expectFailure('corrupt.png');
      await tester.tap(retry);
      final decoded = find.byWidgetPredicate(
        (w) => w is RawImage && w.image != null,
      );
      await _pumpUntil(tester, () => decoded.evaluate().isNotEmpty);
      expect(decoded, findsOneWidget);
      expect(find.text('加载失败'), findsNothing);
      expect(find.text('corrupt.png').hitTestable(), findsOneWidget);
      expect(api.calls, ['corrupt', 'corrupt']);
      expect(api.evicted, ['corrupt']);
      await _swipe(tester, 190);
      expect(find.text('first.png').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'a video play failure retries the selected clip with a fresh player and restores paging',
    (tester) async {
      final previous = VideoPlayerPlatform.instance;
      final player = _Player(failFirstPlay: true);
      VideoPlayerPlatform.instance = player;
      addTearDown(() => VideoPlayerPlatform.instance = previous);
      final api = _GalleryApi();
      addTearDown(api.close);
      await _open(tester, api, [
        _entry('first'),
        _entry('clip', video: true),
        _entry('after'),
      ], 1);
      final retry = find.text('重试').hitTestable();
      await _pumpUntil(tester, () => retry.evaluate().isNotEmpty);
      _expectFailure('clip.mp4');
      await _swipe(tester, 190);
      _expectFailure('clip.mp4');
      await tester.tap(retry);
      await _pumpUntil(tester, () => player.playing);
      expect(player.playing, isTrue);
      expect(player.playersCreated, 2);
      expect(api.calls, ['clip', 'clip']);
      expect(api.evicted, isEmpty);
      expect(api.sources.first.closed, isTrue);
      expect(find.text('加载失败'), findsNothing);
      expect(find.text('clip.mp4').hitTestable(), findsOneWidget);
      await _swipe(tester, 190);
      expect(find.text('first.png').hitTestable(), findsOneWidget);
      await _pumpUntil(tester, () => api.video.closed);
      expect(api.video.closed, isTrue);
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
