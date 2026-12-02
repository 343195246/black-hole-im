import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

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
  final checked = <String>[];
  final forbidden = <String>{};
  Completer<void>? pendingCheck;
  int retryFailures;
  final delayed = Completer<Uint8List>();
  final delayedVideo = Completer<FixtureVideoSource>();
  final sources = <_Source>[];
  _Source get video => sources.last;
  @override
  Future<void> authorizeAttachmentPreview(
    Session session,
    FixtureAttachment item,
  ) async {
    checked.add(item.id);
    await pendingCheck?.future;
    if (forbidden.contains(item.id))
      throw const ImApiError('FORBIDDEN', status: 403);
  }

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
    return Uint8List.fromList(_image);
  }
}

class _Player extends VideoPlayerPlatform {
  _Player({this.failFirstPlay = false});
  bool failFirstPlay;
  bool released = false;
  bool playing = false;
  Duration position = Duration.zero;
  int playersCreated = 0;
  final live = <int>{};
  int peak = 0;
  @override
  Future<void> init() async {}
  @override
  Future<int> createWithOptions(VideoCreationOptions options) async {
    live.add(++playersCreated);
    if (live.length > peak) peak = live.length;
    return playersCreated;
  }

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
  Future<void> dispose(int playerId) async {
    live.remove(playerId);
    released = true;
  }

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
  bool chunked = true,
  bool download = true,
}) => (
  attachment: FixtureAttachment(
    id,
    video ? '$id.mp4' : '$id.png',
    9 * 1000 * 1000,
    video ? 'video/mp4' : 'image/png',
    [],
    [],
    chunkedVideo: video && chunked,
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

Future<void> _waitForPhoto(WidgetTester tester) => _pumpUntil(
  tester,
  () => tester
      .widgetList<RawImage>(find.byType(RawImage).hitTestable())
      .any((image) => image.image != null),
);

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
      await _waitForPhoto(tester);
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
      await _waitForPhoto(tester);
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
      await _waitForPhoto(tester);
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
      expect(player.playing, isFalse);
      Navigator.of(tester.element(find.byType(PageView))).pop();
      await tester.pumpAndSettle();
      await _pumpUntil(tester, () => api.video.closed);
      expect(api.video.closed, isTrue);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'video scrubbing stays on the same page, replay reuses its paused player, and exit releases the source',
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
      await _waitForPhoto(tester);
      await tester.pumpAndSettle();
      expect(find.text('after.png'), findsOneWidget);
      expect(player.playing, isFalse);
      expect(api.video.closed, isFalse);
      await _swipe(tester, 190);
      await _pumpUntil(tester, () => player.playing);
      expect(player.playersCreated, 1);
      expect(api.checked, contains('clip'));
      expect(api.calls, ['clip', 'after']);
      Navigator.of(tester.element(find.byType(PageView))).pop();
      await tester.pumpAndSettle();
      await _pumpUntil(tester, () => api.video.closed);
      expect(player.released, isTrue);
      expect(api.video.closed, isTrue);
      expect(api.calls, ['clip', 'after']);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'photo replay reuses decoded pixels after framework eviction and clears them on denied reentry',
    (tester) async {
      final api = _GalleryApi();
      addTearDown(api.close);
      await _open(tester, api, [_entry('a'), _entry('b'), _entry('c')], 0);
      ui.Image? current() {
        final visible = find.byType(RawImage).hitTestable();
        for (final image in tester.widgetList<RawImage>(visible)) {
          if (image.image case final pixels?) return pixels;
        }
        return null;
      }

      await _pumpUntil(tester, () => current() != null);
      final original = current()!.clone();
      addTearDown(original.dispose);
      await _swipe(tester, -200);
      await _swipe(tester, -200);
      PaintingBinding.instance.imageCache.clear();
      PaintingBinding.instance.imageCache.clearLiveImages();
      await _swipe(tester, 200);
      await _swipe(tester, 200);
      await _pumpUntil(tester, () => current()?.isCloneOf(original) == true);
      expect(current()?.isCloneOf(original), isTrue);
      expect(api.calls.where((id) => id == 'a'), hasLength(1));
      expect(api.checked, contains('a'));
      await _swipe(tester, -200);
      api.forbidden.add('a');
      await _swipe(tester, 200);
      expect(find.text('加载失败').hitTestable(), findsOneWidget);
      expect(current()?.isCloneOf(original), isNot(true));
      expect(api.calls.where((id) => id == 'a'), hasLength(1));
    },
  );

  testWidgets(
    'legacy file and chunked video share a two-player budget and release on background',
    (tester) async {
      final previous = VideoPlayerPlatform.instance;
      final player = _Player();
      VideoPlayerPlatform.instance = player;
      addTearDown(() => VideoPlayerPlatform.instance = previous);
      final api = _GalleryApi();
      addTearDown(api.close);
      await _open(tester, api, [
        _entry('old', video: true, chunked: false),
        _entry('stream', video: true),
        _entry('third', video: true),
      ], 0);
      await _pumpUntil(tester, () => player.playing);
      expect(player.playersCreated, 1);
      await _swipe(tester, -200);
      await _pumpUntil(
        tester,
        () => player.playersCreated == 2 && player.playing,
      );
      await _swipe(tester, 200);
      await _pumpUntil(tester, () => player.playing);
      expect(api.calls.where((id) => id == 'old'), hasLength(1));
      expect(player.playersCreated, 2);
      await _swipe(tester, -200);
      await _swipe(tester, -200);
      await _pumpUntil(tester, () => player.playersCreated == 3);
      expect(player.peak, 2);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump();
      await _pumpUntil(tester, () => player.live.isEmpty);
      expect(player.live, isEmpty);
      expect(api.sources.every((source) => source.closed), isTrue);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await _pumpUntil(
        tester,
        () => player.playersCreated == 4 && player.playing,
      );
      expect(find.text('third.mp4').hitTestable(), findsOneWidget);
      expect(player.playersCreated, 4);
      expect(player.peak, 2);
      await tester.pumpWidget(const SizedBox());
      await _pumpUntil(tester, () => player.live.isEmpty);
    },
  );

  testWidgets(
    'a parked video cannot restart while preview permission is pending or after denial',
    (tester) async {
      final previous = VideoPlayerPlatform.instance;
      final player = _Player();
      VideoPlayerPlatform.instance = player;
      addTearDown(() => VideoPlayerPlatform.instance = previous);
      final api = _GalleryApi();
      addTearDown(api.close);
      await _open(tester, api, [
        _entry('clip', video: true),
        _entry('photo'),
      ], 0);
      await _pumpUntil(tester, () => player.playing);
      await _swipe(tester, -200);
      await _waitForPhoto(tester);
      final check = api.pendingCheck = Completer<void>();
      api.forbidden.add('clip');
      await _swipe(tester, 200);
      expect(api.checked, contains('clip'));
      expect(player.playing, isFalse);
      expect(player.playersCreated, 1);
      check.complete();
      await _pumpUntil(tester, () => api.video.closed);
      expect(api.video.closed, isTrue);
      expect(player.live, isEmpty);
      expect(player.playersCreated, 1);
      expect(find.text('加载失败').hitTestable(), findsOneWidget);
    },
  );

  testWidgets('a failed initial play cannot enter the replay pool on swipe', (
    tester,
  ) async {
    final previous = VideoPlayerPlatform.instance;
    final player = _Player(failFirstPlay: true);
    VideoPlayerPlatform.instance = player;
    addTearDown(() => VideoPlayerPlatform.instance = previous);
    final api = _GalleryApi();
    addTearDown(api.close);
    await _open(tester, api, [
      _entry('broken', video: true),
      _entry('photo'),
    ], 0);
    await _pumpUntil(
      tester,
      () => find.text('重试').hitTestable().evaluate().isNotEmpty,
    );
    await _swipe(tester, -200);
    await _pumpUntil(tester, () => api.sources.first.closed);
    expect(api.sources.first.closed, isTrue);
    expect(player.live, isEmpty);
    await _swipe(tester, 200);
    await _pumpUntil(tester, () => player.playing);
    expect(player.playing, isTrue);
    expect(player.playersCreated, 2);
    Navigator.of(tester.element(find.byType(PageView))).pop();
    await tester.pumpAndSettle();
    await _pumpUntil(tester, () => player.live.isEmpty);
  });
}
