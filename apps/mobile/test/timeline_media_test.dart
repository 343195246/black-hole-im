import 'dart:async';
import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/api/fixture_video_source.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/attachment_message.dart';
import 'package:black_hole_im/timeline_media.dart' show TimelineThumbnails;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart';

class _Source implements FixtureVideoSource {
  _Source(String id) : url = Uri.parse('http://127.0.0.1/$id');
  @override
  final Uri url;
  @override
  Future<void> close() async {}
}

class _Api extends ImApi {
  _Api()
    : super(baseUri: Uri.parse('https://fixture.invalid'), allowFixture: false);
  Uint8List bytes = Uint8List(0);
  int downloads = 0, checks = 0;
  bool denied = false;
  bool offline = false;
  @override
  Future<FixtureVideoSource> openFixtureVideo(
    Session session,
    FixtureAttachment item,
  ) async => _Source(item.id);
  @override
  Future<Uint8List> downloadFixtureAttachment(
    Session session,
    FixtureAttachment item, {
    AttachmentProgress? onProgress,
    HttpClient? transport,
    bool export = false,
  }) async {
    downloads++;
    return bytes;
  }

  @override
  Future<void> authorizeAttachmentPreview(
    Session session,
    FixtureAttachment item,
  ) async {
    checks++;
    if (denied) throw const ImApiError('FORBIDDEN', status: 403);
    if (offline) throw const ImApiError('NETWORK');
  }
}

class _Players extends VideoPlayerPlatform {
  int next = 0, peak = 0;
  final active = <int>{}, playing = <int>{};
  final streams = <int, StreamController<VideoEvent>>{};
  final volumes = <int, double>{};
  @override
  Future<void> init() async {}
  @override
  Future<int> createWithOptions(VideoCreationOptions options) async {
    final id = ++next;
    active.add(id);
    streams[id] = StreamController<VideoEvent>()
      ..add(
        VideoEvent(
          eventType: VideoEventType.initialized,
          size: const Size(160, 90),
          duration: const Duration(seconds: 20),
        ),
      );
    if (active.length > peak) peak = active.length;
    return id;
  }

  @override
  Stream<VideoEvent> videoEventsFor(int id) => streams[id]!.stream;
  @override
  Future<void> setMixWithOthers(bool value) async {}
  @override
  Future<void> setLooping(int id, bool loop) async {}
  @override
  Future<void> setVolume(int id, double v) async {
    volumes[id] = v;
  }

  @override
  Future<void> setPlaybackSpeed(int id, double v) async {}
  @override
  Future<void> play(int id) async {
    playing.add(id);
  }

  @override
  Future<void> pause(int id) async {
    playing.remove(id);
  }

  @override
  Future<Duration> getPosition(int id) async => Duration.zero;
  @override
  Future<void> dispose(int id) async {
    active.remove(id);
    playing.remove(id);
    await streams.remove(id)?.close();
  }

  @override
  Widget buildViewWithOptions(VideoViewOptions options) => const SizedBox();
}

Future<Uint8List> _photo(int width, int height) async {
  final recorder = ui.PictureRecorder();
  final canvas = ui.Canvas(recorder);
  canvas.drawColor(const ui.Color(0xff804021), ui.BlendMode.src);
  for (var x = 0; x < width; x += 10) {
    canvas.drawRect(
      ui.Rect.fromLTWH(x.toDouble(), 0, 4, height.toDouble()),
      ui.Paint()..color = const ui.Color(0xffc0a078),
    );
  }
  final picture = recorder.endRecording();
  final image = await picture.toImage(width, height);
  final data = await image.toByteData(format: ui.ImageByteFormat.png);
  image.dispose();
  picture.dispose();
  return data!.buffer.asUint8List();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const session = Session('token', 'dev', DeviceStatus.active);
  test('decoded previews are bounded, checked again on a cache hit and isolated by account', () async {
    final api = _Api()..bytes = await _photo(1280, 960);
    final cache = TimelineThumbnails();
    addTearDown(api.close);
    addTearDown(cache.dispose);
    const item = FixtureAttachment(
      'id',
      'photo.png',
      100000,
      'image/png',
      [],
      [],
    );
    final first = (await cache.load(Object(), api, session, item, 320))!;
    expect(first.height, 320);
    expect(first.width, 427);
    first.dispose();
    final second = (await cache.load(Object(), api, session, item, 320))!;
    second.dispose();
    expect(api.downloads, 1);
    expect(api.checks, 1);
    final other = (await cache.load(
      Object(),
      api,
      const Session('another', 'dev', DeviceStatus.active),
      item,
      320,
    ))!;
    other.dispose();
    expect(api.downloads, 2);
    api.offline = true;
    final offline = await cache.load(Object(), api, session, item, 320);
    expect(offline, isNotNull);
    offline!.dispose();
    expect(api.downloads, 3);
    api.offline = false;
    api.denied = true;
    expect(await cache.load(Object(), api, session, item, 320), isNull);
    expect(cache.retainedBytes, 427 * 320 * 4);
    for (var i = 0; i < 12; i++) {
      final image = await cache.load(
        Object(),
        api,
        session,
        FixtureAttachment('$i', 'photo.png', 1000, 'image/png', [], []),
        640,
      );
      image!.dispose();
      expect(cache.retainedBytes, lessThanOrEqualTo(16 * 1024 * 1024));
    }
  });

  testWidgets(
    'nine visible album videos start two muted players, release them for the viewer and on exit',
    (tester) async {
      final api = _Api();
      final coordinator = InlineVideoPlayback();
      final old = VideoPlayerPlatform.instance;
      final players = _Players();
      VideoPlayerPlatform.instance = players;
      addTearDown(() {
        VideoPlayerPlatform.instance = old;
        coordinator.dispose();
        api.close();
      });
      final scroll = ScrollController();
      addTearDown(scroll.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 300,
              height: 300,
              child: ListView(
                controller: scroll,
                children: [
                  Wrap(
                    children: List.generate(
                      9,
                      (i) => SizedBox.square(
                        dimension: 90,
                        child: AttachmentMessage(
                          key: ValueKey(i),
                          api: api,
                          session: session,
                          inlinePlayback: coordinator,
                          compactLabel: '$i/9',
                          attachment: FixtureAttachment(
                            'v$i',
                            'v$i.mp4',
                            90000000,
                            'video/mp4',
                            [],
                            [],
                            chunkedVideo: true,
                          ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(height: 900),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 160));
      await tester.pump();
      expect(players.playing, hasLength(2));
      expect(players.peak, 2);
      for (final id in players.playing) {
        expect(players.volumes[id], 0);
      }
      final viewer = Object();
      expect(coordinator.openViewer(viewer), isTrue);
      var settled = coordinator.releasingPlayers == null;
      coordinator.releasingPlayers?.then((_) => settled = true);
      for (var i = 0; i < 20 && !settled; i++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 5)),
        );
        await tester.pump();
      }
      expect(settled, isTrue);
      expect(players.active, isEmpty);
      coordinator.closeViewer(viewer);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 160));
      await tester.pump();
      expect(players.playing, hasLength(2));
      scroll.jumpTo(580);
      await tester.pump();
      for (var i = 0; i < 20 && players.active.isNotEmpty; i++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 5)),
        );
        await tester.pump();
      }
      expect(players.active, isEmpty);
      expect(players.peak, 2);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'an old low-resolution poster upgrades to the tile physical resolution and survives a short drag',
    (tester) async {
      final api = _Api(), coordinator = InlineVideoPlayback();
      addTearDown(api.close);
      addTearDown(coordinator.dispose);
      final poster = (await tester.runAsync(() => _photo(32, 24)))!;
      api.bytes = (await tester.runAsync(() => _photo(1280, 960)))!;
      tester.view.devicePixelRatio = 3;
      tester.view.physicalSize = const Size(900, 1200);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);
      final scroll = ScrollController();
      addTearDown(scroll.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 80,
              height: 180,
              child: ListView(
                controller: scroll,
                children: [
                  const SizedBox(height: 20),
                  SizedBox.square(
                    dimension: 80,
                    child: AttachmentMessage(
                      api: api,
                      session: session,
                      inlinePlayback: coordinator,
                      compactLabel: '1/1',
                      attachment: FixtureAttachment(
                        'id',
                        'photo.png',
                        900000,
                        'image/png',
                        [],
                        [],
                        poster: poster,
                      ),
                    ),
                  ),
                  const SizedBox(height: 1000),
                ],
              ),
            ),
          ),
        ),
      );
      expect(api.downloads, 0);
      await tester.pump(const Duration(milliseconds: 150));
      final sharp = find.byWidgetPredicate(
        (w) => w is RawImage && (w.image?.height ?? 0) >= 240,
      );
      await tester.runAsync(() async {
        for (var i = 0; i < 80 && sharp.evaluate().isEmpty; i++) {
          await Future<void>.delayed(const Duration(milliseconds: 10));
          await tester.pump();
        }
      });
      expect(sharp, findsOneWidget);
      expect(api.downloads, 1);
      final gesture = await tester.startGesture(const Offset(30, 80));
      await gesture.moveBy(const Offset(0, -24));
      await tester.pump();
      expect(sharp, findsOneWidget);
      await gesture.up();
      await tester.pumpAndSettle();
      await tester.pump(const Duration(milliseconds: 160));
      expect(sharp, findsOneWidget);
      expect(api.downloads, 1);
      expect(api.checks, 0);
      await tester.pumpWidget(const SizedBox());
    },
  );
}
