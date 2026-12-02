import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/attachment_message.dart';
import 'package:black_hole_im/media_album.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support/media_viewer.dart';

class _PreviewApi extends ImApi {
  _PreviewApi({this.firstFailure})
    : super(baseUri: Uri.parse('https://fixture.invalid'), allowFixture: false);

  final ImApiError? firstFailure;
  final complete = Completer<Uint8List>();
  final downloads = <String>[];

  @override
  Future<Uint8List> downloadFixtureAttachment(
    Session session,
    FixtureAttachment attachment, {
    AttachmentProgress? onProgress,
    HttpClient? transport,
    bool export = false,
  }) {
    downloads.add(attachment.id);
    if (downloads.length == 1 && firstFailure != null) {
      return Future.error(firstFailure!);
    }
    onProgress?.call(25, 100);
    return complete.future;
  }
}

void main() {
  const session = Session('token', 'dev', DeviceStatus.active);
  final png = base64Decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  );
  testWidgets(
    'nine mixed previews fit in three rows and protected images open without a save action',
    (tester) async {
      final api = _PreviewApi();
      addTearDown(api.close);
      final playback = InlineVideoPlayback();
      addTearDown(playback.dispose);
      final items = List.generate(
        9,
        (i) => FixtureAttachment(
          'id$i',
          i.isEven ? 'a.png' : 'v.mp4',
          900000,
          i.isEven ? 'image/png' : 'video/mp4',
          [],
          [],
          poster: png,
        ),
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Align(
              alignment: Alignment.topLeft,
              child: SizedBox(
                width: 260,
                child: AlbumMessage(
                  album: MediaAlbum('说明', items),
                  api: api,
                  session: session,
                  allowDownload: false,
                  playback: playback,
                ),
              ),
            ),
          ),
        ),
      );
      expect(find.byType(AttachmentMessage), findsNWidgets(9));
      expect(find.text('说明'), findsOneWidget);
      Offset position(int i) => tester.getTopLeft(find.byKey(ValueKey('id$i')));
      expect(position(0).dy, position(2).dy);
      expect(position(3).dx, position(0).dx);
      expect(position(8).dy, greaterThan(position(5).dy));
      expect(api.downloads, isEmpty);
      await tester.tap(find.byKey(const ValueKey('id0')));
      await tester.pump();
      expect(api.downloads, ['id0']);
      api.complete.complete(png);
      await waitForViewerPhoto(tester, 'a.png');
      expect(find.byType(InteractiveViewer), findsOneWidget);
      expect(find.byTooltip('保存媒体'), findsNothing);
    },
  );
  testWidgets(
    'media reports progress and opens an image viewer with pinch and swipe',
    (tester) async {
      final api = _PreviewApi();
      addTearDown(api.close);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: AttachmentMessage(
              attachment: const FixtureAttachment(
                'att',
                'image.png',
                820000,
                'image/png',
                [],
                [],
              ),
              api: api,
              session: session,
            ),
          ),
        ),
      );
      final semantics = tester.ensureSemantics();
      try {
        await tester.pump();
        await tester.tap(find.bySemanticsLabel('查看图片'));
      } finally {
        semantics.dispose();
      }
      await tester.pump();
      expect(find.text('下载图片 25%'), findsOneWidget);
      api.complete.complete(png);
      await waitForViewerPhoto(tester, 'image.png');
      expect(find.byType(Image), findsOneWidget);
      final viewer = find.byType(InteractiveViewer);
      expect(viewer, findsOneWidget);
      expect(find.byTooltip('关闭媒体查看器'), findsOneWidget);
      final center = tester.getCenter(viewer);
      final left = await tester.startGesture(center - const Offset(40, 0));
      final right = await tester.startGesture(center + const Offset(40, 0));
      await left.moveBy(const Offset(-80, 0));
      await right.moveBy(const Offset(80, 0));
      await left.up();
      await right.up();
      await tester.pumpAndSettle();
      final transform = tester
          .widget<InteractiveViewer>(viewer)
          .transformationController!;
      expect(transform.value.getMaxScaleOnAxis(), greaterThan(1));
      await tester.drag(viewer, const Offset(0, 150));
      await tester.pumpAndSettle();
      expect(viewer, findsOneWidget);
      transform.value = transform.value.clone()..setIdentity();
      await tester.pump();
      await tester.drag(viewer, const Offset(0, 150));
      await tester.pumpAndSettle();
      expect(find.byTooltip('关闭媒体查看器'), findsNothing);
      expect(find.byType(Image), findsOneWidget);
      expect(find.byTooltip('下载媒体'), findsOneWidget);
    },
  );

  testWidgets('failed image preview leaves an inline error and can retry', (
    tester,
  ) async {
    const failure = ImApiError('ATTACHMENT_NOT_READY');
    final api = _PreviewApi(firstFailure: failure);
    addTearDown(api.close);
    final semantics = tester.ensureSemantics();
    try {
      final image = find.bySemanticsLabel('查看图片');
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: AttachmentMessage(
              attachment: const FixtureAttachment(
                'att',
                'image.png',
                820000,
                'image/png',
                [],
                [],
              ),
              api: api,
              session: session,
            ),
          ),
        ),
      );
      await tester.tap(image);
      await tester.pumpAndSettle();
      expect(find.text(failure.message), findsOneWidget);
      expect(find.byType(SnackBar), findsNothing);
      expect(find.byType(InteractiveViewer), findsNothing);

      await tester.tap(image);
      await tester.pump();
      expect(api.downloads, ['att', 'att']);
      expect(find.text(failure.message), findsNothing);
      expect(find.text('下载图片 25%'), findsOneWidget);
      api.complete.complete(png);
      await tester.pumpAndSettle();
      expect(find.byType(InteractiveViewer), findsOneWidget);
    } finally {
      semantics.dispose();
    }
  });

  testWidgets(
    'small images load into the message cover without opening a route',
    (tester) async {
      final api = _PreviewApi();
      addTearDown(api.close);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: AttachmentMessage(
              attachment: const FixtureAttachment(
                'att',
                'image.png',
                820,
                'image/png',
                [],
                [],
              ),
              api: api,
              session: session,
            ),
          ),
        ),
      );
      expect(find.byType(Image), findsNothing);
      api.complete.complete(png);
      await tester.pumpAndSettle();
      expect(find.byType(Image), findsOneWidget);
      expect(find.byType(InteractiveViewer), findsNothing);
    },
  );

  testWidgets(
    'all visible videos load independently, including at the viewport edge',
    (tester) async {
      final api = _PreviewApi();
      final playback = InlineVideoPlayback();
      final scroll = ScrollController();
      addTearDown(api.close);
      addTearDown(playback.dispose);
      addTearDown(scroll.dispose);
      Widget video(String id, int size) => AttachmentMessage(
        attachment: FixtureAttachment(id, '$id.mp4', size, 'video/mp4', [], []),
        api: api,
        session: session,
        inlinePlayback: playback,
      );

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 320,
              height: 300,
              child: ListView(
                controller: scroll,
                children: [
                  const SizedBox(height: 340),
                  video('small', 2000000),
                  video('large', 9000000),
                  const SizedBox(height: 400),
                ],
              ),
            ),
          ),
        ),
      );
      expect(api.downloads, isEmpty);
      scroll.jumpTo(46);
      await tester.pump();
      expect(api.downloads, isEmpty);
      scroll.jumpTo(47);
      await tester.pump();
      expect(api.downloads, ['small']);
      scroll.jumpTo(300);
      await tester.pump();
      expect(api.downloads, ['small', 'large']);
      await tester.pump();
      final buffers = find.byWidgetPredicate(
        (widget) =>
            widget is CircularProgressIndicator &&
            widget.semanticsLabel == '正在缓冲视频',
      );
      expect(buffers, findsNWidgets(2));
      scroll.jumpTo(550);
      await tester.pump();
      await tester.pump();
      expect(buffers, findsOneWidget);
      playback.setForeground(false);
      await tester.pump();
      expect(buffers, findsNothing);
      playback.setForeground(true);
      await tester.pump();
      expect(api.downloads, ['small', 'large', 'large']);
      await tester.pumpWidget(const SizedBox.shrink());
      api.complete.complete(Uint8List(0));
    },
  );

  testWidgets('portrait and landscape covers retain their image proportions', (
    tester,
  ) async {
    final images = [
      'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAHCAIAAACgB3uHAAAAEUlEQVR4nGPYohsMRwxU5QAACBkhsdJO93sAAAAASUVORK5CYII=',
      'iVBORw0KGgoAAAANSUhEUgAAAAcAAAAECAIAAADNpLIqAAAAEUlEQVR4nGPYohuMiRgoFgUA1X8hsVQ1DHUAAAAASUVORK5CYII=',
    ];
    final portrait = _PreviewApi();
    final landscape = _PreviewApi();
    addTearDown(portrait.close);
    addTearDown(landscape.close);
    Widget image(String id, _PreviewApi api) => AttachmentMessage(
      attachment: FixtureAttachment(id, '$id.png', 100, 'image/png', [], []),
      api: api,
      session: session,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 280,
            child: ListView(
              children: [
                image('portrait', portrait),
                image('landscape', landscape),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.runAsync(() async {
      portrait.complete.complete(base64Decode(images[0]));
      landscape.complete.complete(base64Decode(images[1]));
      for (var attempt = 0; attempt < 20; attempt++) {
        await tester.pump();
        if (tester
                    .widget<AspectRatio>(find.byType(AspectRatio).first)
                    .aspectRatio ==
                4 / 7 &&
            tester
                    .widget<AspectRatio>(find.byType(AspectRatio).last)
                    .aspectRatio ==
                7 / 4) {
          break;
        }
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
    });
    final covers = find.byType(AspectRatio);
    final narrow = tester.getSize(covers.first);
    final wide = tester.getSize(covers.last);
    expect(narrow.height, closeTo(300, 0.01));
    expect(narrow.width / narrow.height, closeTo(4 / 7, 0.01));
    expect(wide.width, 280);
    expect(wide.width / wide.height, closeTo(7 / 4, 0.01));
    expect(find.byType(InteractiveViewer), findsNothing);
    for (final image in tester.widgetList<Image>(find.byType(Image))) {
      expect(image.fit, BoxFit.contain);
    }
  });

  testWidgets(
    'documents show a format icon and formatted size without preview',
    (tester) async {
      final api = _PreviewApi();
      addTearDown(api.close);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: AttachmentMessage(
              attachment: const FixtureAttachment(
                'att',
                'report.pdf',
                1200,
                null,
                [],
                [],
              ),
              api: api,
              session: session,
            ),
          ),
        ),
      );
      expect(find.text('report.pdf'), findsOneWidget);
      expect(find.text('PDF · 1.2 KB'), findsOneWidget);
      expect(find.byIcon(Icons.picture_as_pdf_outlined), findsOneWidget);
      expect(find.byTooltip('下载文件'), findsOneWidget);
      expect(find.text('查看图片'), findsNothing);
    },
  );
}
