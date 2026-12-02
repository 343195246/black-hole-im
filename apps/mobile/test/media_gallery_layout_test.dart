import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/attachment_message.dart';
import 'package:flutter/rendering.dart' show RenderRepaintBoundary;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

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

  @override
  Future<Uint8List> downloadFixtureAttachment(
    Session session,
    FixtureAttachment item, {
    AttachmentProgress? onProgress,
    HttpClient? transport,
    bool export = false,
  }) async {
    loads.add(item.id);
    return item.id == 'second' ? delayed.future : first;
  }
}

typedef _MediaFrame = ({Rect? painted, int originalPixels, bool previous});

Future<_MediaFrame> _frame(WidgetTester tester, GlobalKey key) async {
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
      for (int i = 0; i < bytes.length; i += 4) {
        final red = bytes[i] > 200 && bytes[i + 1] < 60 && bytes[i + 2] < 70;
        final green = bytes[i] < 60 && bytes[i + 1] > 185 && bytes[i + 2] < 100;
        previous |= bytes[i] == 68 && bytes[i + 1] == 98 && bytes[i + 2] == 202;
        if (!red && !green) continue;
        final x = (i ~/ 4) % image.width;
        final y = (i ~/ 4) ~/ image.width;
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
                        '$id.png',
                        2000,
                        'image/png',
                        [],
                        [],
                        poster: id == 'second' ? embedded : null,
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
      },
    );
  }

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
      api.delayed.completeError(const ImApiError('ATTACHMENT_NOT_READY'));
      await tester.pumpAndSettle();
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
