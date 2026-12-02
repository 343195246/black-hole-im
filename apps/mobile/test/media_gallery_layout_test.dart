import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/api/fixture_video_source.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/attachment_message.dart';
import 'package:flutter/rendering.dart' show RenderRepaintBoundary;
import 'package:flutter/services.dart' show MethodChannel;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart';

// Solid colours make the painted image edges measurable independently of the
// widget tree. Both images are deliberately smaller than the phone viewport.
final _poster = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAIAAAA8r+mnAAAAEUlEQVR4nGN4LquJFTFQTwIAcc0loXl7yS8AAAAASUVORK5CYII=',
);
final _original = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAAE0lEQVR4nGOQv+1JEmIY1UALDQCZvaGBnKNS6gAAAABJRU5ErkJggg==',
);
final _first = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAYAAAADCAIAAAA/Y+msAAAAEUlEQVR4nGNwSTqFhhiIEgIA2FsZ4ZskH8UAAAAASUVORK5CYII=',
);

class _LayoutApi extends ImApi {
  _LayoutApi()
    : super(baseUri: Uri.parse('https://example.invalid'), allowFixture: false);
  final delayed = Completer<Uint8List>();
  final loads = <String>[];
  final first = Uint8List.fromList(_first);
  AttachmentProgress? reportDownloadProgress;
  final videoSource = Completer<FixtureVideoSource>();

  @override
  Future<void> authorizeAttachmentPreview(
    Session session,
    FixtureAttachment item,
  ) async {}

  @override
  Future<FixtureVideoSource> openFixtureVideo(
    Session session,
    FixtureAttachment item,
  ) {
    loads.add(item.id);
    return videoSource.future;
  }

  @override
  Future<Uint8List> downloadFixtureAttachment(
    Session session,
    FixtureAttachment item, {
    AttachmentProgress? onProgress,
    HttpClient? transport,
    bool export = false,
  }) async {
    loads.add(item.id);
    if (item.id == 'second') {
      reportDownloadProgress = onProgress;
      return delayed.future;
    }
    return first;
  }
}

class _VideoSource implements FixtureVideoSource {
  bool closed = false;
  @override
  Uri get url => Uri.parse('http://127.0.0.1:49152/this-video');
  @override
  Future<void> close() async => closed = true;
}

class _DelayedPlayer extends VideoPlayerPlatform {
  final events = StreamController<VideoEvent>();
  Duration position = Duration.zero;
  bool playing = false;

  @override
  Future<void> init() async {}
  @override
  Future<int> createWithOptions(VideoCreationOptions options) async => 1;
  @override
  Stream<VideoEvent> videoEventsFor(int playerId) => events.stream;
  @override
  Future<void> dispose(int playerId) async {}
  @override
  Future<void> play(int playerId) async => playing = true;
  @override
  Future<void> pause(int playerId) async => playing = false;
  @override
  Future<void> setLooping(int playerId, bool looping) async {}
  @override
  Future<void> setPlaybackSpeed(int playerId, double speed) async {}
  @override
  Future<void> setVolume(int playerId, double volume) async {}
  @override
  Future<void> setPreventsDisplaySleepDuringVideoPlayback(
    int playerId,
    bool prevents,
  ) async {}
  @override
  Future<Duration> getPosition(int playerId) async => position;
  @override
  Widget buildView(int playerId) => const ColoredBox(color: Color(0xff12425e));
}

// Distinct from the red 8x4 message thumbnail. A 960x480 green JPEG with a
// narrow vertical stripe makes it possible to identify the actual frame.
final _fullSizeVideoCover = Uint8List.fromList(
  gzip.decode(
    base64Decode(
      'H4sIAAAAAAAACu3Wb1AUdRgH8Oe3v132/sHdwt5Jf6ZLxFy1ZhQszXG8kA6VF9VSRtoMimWoL0IsEjHbhIq8pilK'
      'TZwx4pQ0nebGhCAHBi/RrJhB0UTB8ERFiVDw8K7juP015/RnuulFf97czP2e2e+7nZ39vnie+ZCzxAOm7KyFWYAQ'
      'gmWwDIB0QyZghgk/GGMWY5bTcBzLcjqej9MYdAaDXqfXxyckmuIThAS93mQxCUmi2Ww2GMclW8TkRNEshj+CMMty'
      'LKflOK0Yr48X//WQwyBokAcfxigFGAFhAZFWsAIgDt0e+G0Qg1kujtdodXrSCvUmYBDGDIvDfw2ANiIGAytwieOn'
      'Z8Qlyfl8SpGYtqmyRjNh3gG3OefkUGr68rVlWp1lXPIdd068b5I0ecqMBx+aOevh2ZmP2rPmL1iY/eRTi57OfWbx'
      'kueeX/FCwcpVq196ufiVdSXrS8vfePOtirc3Oz74cMvWbR9tr9rh3LW79tM9ez/b98XBuvovGxq/OvT1kdajx745'
      '/u13HadO/3Cm8+y5rou9ly5f6bt6rf+n4ZvekVs+/y+B0XAvBBj9Pn/bSwAGMSyLWT7cCzHrwi8ILDd+elxihszn'
      'FyWlpG3SiPMqaw64tRPSc4bMy9ee1FlSZ1ycOByudrvZPytW9p+a/VHsz15dYMAIGAELYIOfJadjbJqaOsfq20Wg'
      'qkDtafFt3XC0xDY4n0Bae6hZGZzid4wMEDh0gkBDS/q1opabD7gJnH88NJkT5bx8r9suPoFiIHy5elrx3k+gu1Pt'
      'cJW4+NBeAn2LCTS4QrV5w3k7Ff8Sq8/ftzFhpmpvtAU3E6i91+mY2ja3RHI6IBYypHS9p66oDpYS6Fp0w+whUG8d'
      '+97mu0Wgbn/P1FMudSBT7RlrrzlG4HgDT6DINrJblO3rK9o5UX4kFnKPMSgTaDtIoHBpMLu5t+mvi1daTODHlUr3'
      'haqRWRcCFg+B65PULWUOyTUt4HE6JIiBYDeB1bbANmVwgMCq3KbciMV7rCX4uTG4wTu34i4CKeetoVYCHe/LdnOf'
      'dY4o2yEWEnGgIxavv5NAcQ2BwtcKTlxSLj9bTqCxejRHJzmbjlwtc0ifMDEQY+SBjti85tkErtfZBm+0jd5dOPbO'
      'GsWfRCA7wy7mbn91SLaLEANBkSc6cvX2LA2dqQg1B6oz3yVQ+aJR7VX6F0hOh9f4sU5yvh4LoTSiNKI0ojSKhlAa'
      'URpRGlEaRUkojSiNKI0ojaIhlEaURpRGlEZREkojSiNKI0qjaAilEaXR/2UROfcrIZlCWZokAAA=',
    ),
  ),
);

typedef _MediaFrame = ({
  Rect? painted,
  int originalPixels,
  bool previous,
  int sample,
});

Future<_MediaFrame> _frame(
  WidgetTester tester,
  GlobalKey key, {
  Rect? sample,
}) async {
  final boundary =
      key.currentContext!.findRenderObject() as RenderRepaintBoundary;
  return (await tester.runAsync(() async {
    final image = await boundary.toImage();
    try {
      final data = (await image.toByteData(
        format: ui.ImageByteFormat.rawRgba,
      ))!;
      final bytes = data.buffer.asUint8List(
        data.offsetInBytes,
        data.lengthInBytes,
      );
      var left = image.width, top = image.height, right = -1, bottom = -1;
      var originalPixels = 0;
      var previous = false;
      var hash = 0;
      for (int i = 0; i < bytes.length; i += 4) {
        final x = (i ~/ 4) % image.width;
        final y = (i ~/ 4) ~/ image.width;
        if (sample != null &&
            x >= sample.left &&
            x < sample.right &&
            y >= sample.top &&
            y < sample.bottom) {
          hash =
              (31 * hash +
                  bytes[i] +
                  257 * bytes[i + 1] +
                  65537 * bytes[i + 2]) &
              0x3fffffff;
        }
        final red = bytes[i] > 200 && bytes[i + 1] < 60 && bytes[i + 2] < 70;
        final green = bytes[i] < 60 && bytes[i + 1] > 185 && bytes[i + 2] < 100;
        previous |= bytes[i] == 68 && bytes[i + 1] == 98 && bytes[i + 2] == 202;
        if (!red && !green) continue;
        if (green) originalPixels++;
        left = math.min(left, x);
        top = math.min(top, y);
        right = math.max(right, x + 1);
        bottom = math.max(bottom, y + 1);
      }
      return (
        painted: right < 0
            ? null
            : Rect.fromLTRB(
                left.toDouble(),
                top.toDouble(),
                right.toDouble(),
                bottom.toDouble(),
              ),
        originalPixels: originalPixels,
        previous: previous,
        sample: hash,
      );
    } finally {
      image.dispose();
    }
  }))!;
}

Future<GlobalKey> _open(
  WidgetTester tester,
  _LayoutApi api, {
  Uint8List? poster,
  Size viewport = const Size(390, 800),
  List<String> ids = const ['first', 'second'],
  bool secondIsVideo = false,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = viewport;
  tester.view.padding = const FakeViewPadding(top: 24, bottom: 32);
  addTearDown(tester.view.reset);
  final embedded = poster == null ? null : Uint8List.fromList(poster);
  final key = GlobalKey();
  await tester.pumpWidget(
    RepaintBoundary(
      key: key,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        home: Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () => showMediaGallery(
                context,
                items: [
                  for (final id in ids)
                    (
                      attachment: FixtureAttachment(
                        id,
                        id == 'second' && secondIsVideo ? '$id.mp4' : '$id.png',
                        2000,
                        id == 'second' && secondIsVideo
                            ? 'video/mp4'
                            : 'image/png',
                        [],
                        [],
                        poster: id == 'second' ? embedded : null,
                        chunkedVideo: id == 'second' && secondIsVideo,
                      ),
                      allowDownload: true,
                    ),
                ],
                initialIndex: 0,
                api: api,
                session: const Session('token', 'device', DeviceStatus.active),
              ),
              child: const Text('打开'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('打开'));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 350));
  // The engine decodes real images off the widget test's virtual clock.
  var first = await _frame(tester, key);
  for (int i = 0; !first.previous && i < 12; i++) {
    await tester.pump(const Duration(milliseconds: 16));
    first = await _frame(tester, key);
  }
  expect(
    first.previous,
    isTrue,
    reason: 'initial page must be visible before swiping',
  );
  expect(api.loads, [
    'first',
  ], reason: 'embedded covers need no network request');
  return key;
}

void _expectArtwork(_MediaFrame frame, Rect expected, String stage) {
  expect(frame.painted, isNotNull, reason: stage);
  expect(
    frame.painted!,
    rectMoreOrLessEquals(expected, epsilon: 1),
    reason: stage,
  );
}

Finder _indicator(String id) => find.descendant(
  of: find.byWidgetPredicate(
    (widget) => widget is AttachmentMessage && widget.attachment.id == id,
  ),
  matching: find.byWidgetPredicate(
    (widget) =>
        widget is CircularProgressIndicator &&
        widget.semanticsLabel == '正在加载媒体',
  ),
);

Future<void> _expectSpinning(WidgetTester tester, GlobalKey key) async {
  final indicator = _indicator('second');
  expect(indicator, findsOneWidget);
  expect(tester.widget<CircularProgressIndicator>(indicator).value, isNull);
  final bounds = tester.getRect(indicator);
  final before = await _frame(tester, key, sample: bounds);
  await tester.pump(const Duration(milliseconds: 125));
  expect(
    (await _frame(tester, key, sample: bounds)).sample,
    isNot(before.sample),
    reason: 'the loading arc must move even when no new bytes arrive',
  );
}

void main() {
  for (final viewport in [const Size(390, 800), const Size(780, 390)]) {
    testWidgets(
      'swiping, loading, and first decoded frame fit the same content area at $viewport',
      (tester) async {
        final api = _LayoutApi();
        addTearDown(api.close);
        final key = await _open(
          tester,
          api,
          poster: _poster,
          viewport: viewport,
        );
        final appBarBottom = tester.getBottomRight(find.byType(AppBar)).dy;
        final content = Rect.fromLTRB(
          0,
          appBarBottom,
          viewport.width,
          viewport.height - 32,
        );
        final fit = applyBoxFit(BoxFit.contain, const Size(8, 4), content.size);
        final fitted = Alignment.center.inscribe(fit.destination, content);
        final gesture = await tester.startGesture(
          Offset(viewport.width * .85, content.center.dy),
        );
        await gesture.moveBy(Offset(-viewport.width * 10 / 13, 0));
        await tester.pump();
        final drag = await _frame(tester, key);
        expect(
          _indicator('second'),
          findsOneWidget,
          reason:
              'the incoming cover must indicate it is loading during the drag',
        );
        final pages = tester
            .widget<PageView>(find.byType(PageView))
            .controller!;
        Rect visibleArtwork() {
          final remaining = pages.position.viewportDimension - pages.offset;
          return fitted.shift(Offset(remaining, 0)).intersect(content);
        }

        _expectArtwork(drag, visibleArtwork(), 'cover while dragging');
        await gesture.up();
        await tester.pump();
        for (int i = 0; i < 30 && pages.page! < .999; i++) {
          await tester.pump(const Duration(milliseconds: 16));
          _expectArtwork(
            await _frame(tester, key),
            visibleArtwork(),
            'snap frame $i',
          );
        }
        await tester.pump();
        _expectArtwork(
          await _frame(tester, key),
          fitted,
          'landed while original is loading',
        );
        expect(api.loads, ['first', 'second']);
        api.reportDownloadProgress!(64, 100);
        await tester.pump();
        await _expectSpinning(tester, key);
        expect(
          tester
              .widget<CircularProgressIndicator>(_indicator('second'))
              .semanticsValue,
          '64%',
        );
        api.delayed.complete(_original);
        var originalPixels = 0;
        for (int i = 0; i < 12 && originalPixels == 0; i++) {
          await tester.pump(const Duration(milliseconds: 16));
          final arriving = await _frame(tester, key);
          _expectArtwork(arriving, fitted, 'original decode frame $i');
          originalPixels = arriving.originalPixels;
        }
        expect(
          originalPixels,
          greaterThan(fitted.width * fitted.height * .98),
          reason: 'the first decoded original must cover the occupied area',
        );
        expect(
          _indicator('second'),
          findsNothing,
          reason: 'hide the spinner on the first painted original',
        );
      },
    );
  }

  testWidgets(
    'the cover keeps animating through image decode and a decoded revisit paints immediately',
    (tester) async {
      final api = _LayoutApi();
      addTearDown(api.close);
      final key = await _open(tester, api, poster: _poster);
      final bytes = Uint8List.fromList(_original);
      // Park just this image's first decode, leaving cover decoding and the
      // real route, image cache, and frame builders in place.
      final visibleProvider = tester
          .widgetList<Image>(find.byType(Image))
          .map((image) => image.image)
          .whereType<ResizeImage>()
          .firstWhere(
            (provider) =>
                provider.imageProvider is MemoryImage &&
                identical(
                  (provider.imageProvider as MemoryImage).bytes,
                  api.first,
                ),
          );
      final provider = ResizeImage(
        MemoryImage(bytes),
        width: visibleProvider.width,
        height: visibleProvider.height,
        policy: visibleProvider.policy,
      );
      final cacheKey = await provider.obtainKey(ImageConfiguration.empty);
      final decode = Completer<ImageInfo>();
      PaintingBinding.instance.imageCache.putIfAbsent(
        cacheKey,
        () => OneFrameImageStreamCompleter(decode.future),
      );

      await tester.dragFrom(const Offset(320, 440), const Offset(-240, 0));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      api.reportDownloadProgress!(100, 100);
      api.delayed.complete(bytes);
      await tester.pump();
      await tester.pump();
      await _expectSpinning(tester, key);
      final waiting = await _frame(tester, key);
      expect(waiting.originalPixels, 0);
      _expectArtwork(
        waiting,
        const Rect.fromLTRB(0, 326.5, 390, 521.5),
        'waiting for decode',
      );

      final image = await tester.runAsync(() async {
        final codec = await ui.instantiateImageCodec(bytes);
        try {
          return (await codec.getNextFrame()).image;
        } finally {
          codec.dispose();
        }
      });
      decode.complete(ImageInfo(image: image!));
      await tester.pump();
      await tester.pump();
      final ready = await _frame(tester, key);
      expect(ready.originalPixels, greaterThan(390 * 195 * .98));
      expect(_indicator('second'), findsNothing);
      await tester.dragFrom(const Offset(80, 440), const Offset(240, 0));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      expect((await _frame(tester, key)).previous, isTrue);
      expect(find.text('1 / 2').hitTestable(), findsOneWidget);

      final revisit = await tester.startGesture(const Offset(320, 440));
      await revisit.moveBy(const Offset(-240, 0));
      await tester.pump();
      final returning = await _frame(tester, key);
      expect(
        returning.originalPixels,
        greaterThan(0),
        reason:
            'the first visible return frame should already use the decoded original; '
            'artwork bounds ${returning.painted}, spinner ${_indicator('second').evaluate().length}',
      );
      expect(_indicator('second'), findsNothing);
      await revisit.up();
      await tester.pump();
      for (int i = 0; i < 12; i++) {
        await tester.pump(const Duration(milliseconds: 16));
        expect(
          _indicator('second'),
          findsNothing,
          reason: 'cached return frame $i',
        );
      }
      expect(api.loads, ['first', 'second']);
    },
  );

  testWidgets(
    'a revealed video waits for its own sharp opening frame and a playable surface',
    (tester) async {
      final api = _LayoutApi();
      addTearDown(api.close);
      final previous = VideoPlayerPlatform.instance;
      final player = _DelayedPlayer();
      VideoPlayerPlatform.instance = player;
      addTearDown(() => VideoPlayerPlatform.instance = previous);
      final frameBytes = Completer<Uint8List>();
      final probes = <Object?>[];
      const channel = MethodChannel('blackhole/video-poster');
      final messenger = tester.binding.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(channel, (call) async {
        expect(call.method, 'galleryFirstFrame');
        probes.add(call.arguments);
        return frameBytes.future;
      });
      addTearDown(() => messenger.setMockMethodCallHandler(channel, null));

      final key = await _open(
        tester,
        api,
        poster: _poster,
        secondIsVideo: true,
      );
      final drag = await tester.startGesture(const Offset(320, 440));
      await drag.moveBy(const Offset(-240, 0));
      await tester.pump();
      expect(_indicator('second'), findsOneWidget);
      expect(
        (await _frame(tester, key)).painted,
        isNull,
        reason: 'do not magnify the tiny red chat thumbnail',
      );
      await drag.up();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      await _expectSpinning(tester, key);
      final source = _VideoSource();
      api.videoSource.complete(source);
      await tester.pump();
      await tester.pump();
      expect(probes, [firstFrameProbeUri(source.url).toString()]);
      expect(api.loads, [
        'first',
        'second',
      ], reason: 'cover and player share a source');
      await _expectSpinning(tester, key);
      frameBytes.complete(_fullSizeVideoCover);
      const fitted = Rect.fromLTRB(0, 326.5, 390, 521.5);
      var cover = await _frame(tester, key);
      for (var i = 0; cover.originalPixels == 0 && i < 16; i++) {
        await tester.pump(const Duration(milliseconds: 16));
        cover = await _frame(tester, key);
      }
      expect(
        cover.originalPixels,
        greaterThan(fitted.width * fitted.height * .9),
      );
      _expectArtwork(
        cover,
        fitted,
        'native opening frame while player initializes',
      );
      expect(
        find.byWidgetPredicate(
          (w) => w is RawImage && (w.image?.width ?? 0) >= 390,
        ),
        findsOneWidget,
      );
      await _expectSpinning(tester, key);

      player.events.add(
        VideoEvent(
          eventType: VideoEventType.initialized,
          duration: const Duration(seconds: 6),
          size: const Size(960, 480),
        ),
      );
      await tester.pump();
      await tester.pump();
      expect(player.playing, isTrue);
      _expectArtwork(
        await _frame(tester, key),
        fitted,
        'preserve the opening frame while the playback clock is still at zero',
      );
      await _expectSpinning(tester, key);
      player.position = const Duration(milliseconds: 100);
      await tester.pump(const Duration(milliseconds: 250));
      await tester.pump();
      expect(_indicator('second'), findsNothing);
      expect(find.text('暂停').hitTestable(), findsOneWidget);
      expect(
        (await _frame(tester, key)).originalPixels,
        0,
        reason: 'the native player now replaces the opening frame',
      );
      await tester.tap(find.byTooltip('关闭媒体查看器').hitTestable());
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      await player.events.close();
      for (var turn = 0; turn < 40 && !source.closed; turn++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 5)),
        );
        await tester.pump(const Duration(milliseconds: 16));
      }
      expect(source.closed, isTrue);
    },
  );

  testWidgets(
    'cancelling a video swipe retires its opening source even if it arrives late',
    (tester) async {
      final api = _LayoutApi();
      addTearDown(api.close);
      await _open(tester, api, secondIsVideo: true);
      final drag = await tester.startGesture(const Offset(320, 440));
      await drag.moveBy(const Offset(-180, 0));
      await tester.pump();
      expect(api.loads, ['first', 'second']);
      await drag.cancel();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      final source = _VideoSource();
      api.videoSource.complete(source);
      await tester.pump();
      expect(source.closed, isTrue);
      expect(find.text('1 / 2').hitTestable(), findsOneWidget);
    },
  );

  testWidgets(
    'cancelling a swipe preserves the current image and a second swipe can finish',
    (tester) async {
      final api = _LayoutApi();
      addTearDown(api.close);
      final key = await _open(tester, api, poster: _poster);
      final gesture = await tester.startGesture(const Offset(320, 440));
      await gesture.moveBy(const Offset(-210, 0));
      await tester.pump();
      await gesture.cancel();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      final cancelled = await _frame(tester, key);
      expect(cancelled.previous, isTrue);
      expect(cancelled.painted, isNull);
      expect(find.text('1 / 2').hitTestable(), findsOneWidget);
      await tester.dragFrom(const Offset(320, 440), const Offset(-210, 0));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      final landed = await _frame(tester, key);
      expect(landed.previous, isFalse);
      _expectArtwork(
        landed,
        const Rect.fromLTRB(0, 326.5, 390, 521.5),
        'second swipe',
      );
      api.delayed.complete(_original);
      await tester.pump();
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'a failed incoming photo stays selected on a back swipe and can advance to the next photo',
    (tester) async {
      final api = _LayoutApi();
      addTearDown(api.close);
      final key = await _open(
        tester,
        api,
        ids: const ['first', 'second', 'third'],
      );
      await tester.dragFrom(const Offset(330, 400), const Offset(-220, 0));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      expect(find.text('second.png'), findsOneWidget);
      expect((await _frame(tester, key)).previous, isFalse);
      await _expectSpinning(tester, key);
      api.delayed.completeError(const ImApiError('ATTACHMENT_NOT_READY'));
      await tester.pumpAndSettle();
      expect(_indicator('second'), findsNothing);
      final backSwipe = await tester.startGesture(const Offset(80, 400));
      await backSwipe.moveBy(const Offset(220, 0));
      await tester.pump();
      expect(
        (await _frame(tester, key)).previous,
        isFalse,
        reason: 'dragging on a failure must not expose the previous image',
      );
      await backSwipe.up();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      expect(find.text('second.png').hitTestable(), findsOneWidget);
      expect(find.text('2 / 3').hitTestable(), findsOneWidget);
      expect(find.text('加载失败').hitTestable(), findsOneWidget);
      expect(find.text('重试').hitTestable(), findsOneWidget);
      expect(api.loads, ['first', 'second']);
      expect((await _frame(tester, key)).previous, isFalse);
      await tester.dragFrom(const Offset(330, 400), const Offset(-220, 0));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      expect(find.text('third.png').hitTestable(), findsOneWidget);
      expect(find.text('3 / 3').hitTestable(), findsOneWidget);
      expect(api.loads, ['first', 'second', 'third']);
      expect(tester.takeException(), isNull);
    },
  );
}
