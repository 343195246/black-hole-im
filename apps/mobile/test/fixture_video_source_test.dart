import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:black_hole_im/api/fixture_video_source.dart';
import 'package:black_hole_im/api/im_api.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('first-frame probes have their own range budget and leave playback available', () async {
    const item = FixtureAttachment(
      'video',
      'sample.mp4',
      24 * videoChunkSize,
      'video/mp4',
      [],
      [],
      chunkedVideo: true,
    );
    final reads = <(int, int)>[];
    final source = await FixtureVideoSource.open(
      item,
      'token',
      (start, end) => Stream.value(Uint8List(end - start + 1)),
      () {},
      frameBytes: (start, end) {
        reads.add((start, end));
        return Stream.value(Uint8List(end - start + 1));
      },
    );
    final client = HttpClient();
    addTearDown(() async {
      client.close(force: true);
      await source.close();
    });
    final cover = firstFrameProbeUri(source.url);
    Future<HttpClientResponse> get(Uri url, [String? range]) async {
      final request = await client.getUrl(url);
      if (range != null) request.headers.set(HttpHeaders.rangeHeader, range);
      return request.close();
    }

    final head = await (await client.headUrl(cover)).close();
    expect(head.contentLength, item.size);
    await head.drain<void>();
    final unbounded = await get(cover);
    expect(unbounded.statusCode, 416);
    await unbounded.drain<void>();
    final wrongToken = await get(
      cover.replace(path: '/another-token/first-frame'),
      'bytes=0-',
    );
    expect(wrongToken.statusCode, 404);
    await wrongToken.drain<void>();
    expect(reads, isEmpty);

    // Native extractors can seek to the tail for an MP4 index. They receive
    // bounded partial responses, even when they ask for an open-ended range.
    final tail = item.size - 4 * videoChunkSize;
    for (final start in [0, tail, 0, tail]) {
      final response = await get(cover, 'bytes=$start-');
      expect(response.statusCode, 206);
      expect(response.contentLength, 4 * videoChunkSize);
      expect(
        response.headers.value(HttpHeaders.contentRangeHeader),
        'bytes $start-${start + 4 * videoChunkSize - 1}/${item.size}',
      );
      await response.drain<void>();
    }
    final exhausted = await get(cover, 'bytes=0-1');
    expect(exhausted.statusCode, 416);
    await exhausted.drain<void>();
    final playback = await get(source.url, 'bytes=0-1');
    expect(playback.statusCode, 206);
    expect(await playback.expand((chunk) => chunk).toList(), [0, 0]);
    expect(reads, hasLength(4));
  });

  test('a frame seek cannot scan a full blob when the upstream ignores Range', () async {
    const item = FixtureAttachment(
      'video',
      'sample.mp4',
      8 * videoChunkSize,
      'video/mp4',
      [],
      [],
      chunkedVideo: true,
    );
    final upstream = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final origin = Uri.parse('http://127.0.0.1:${upstream.port}');
    final finish = Completer<void>();
    final paths = <String>[];
    String? range;
    upstream.listen((request) async {
      final response = request.response;
      final path = request.uri.path;
      paths.add(path);
      if (path == '/v1/media/blob/download/opaque') {
        range = request.headers.value(HttpHeaders.rangeHeader);
        response.contentLength = item.ciphertextSize;
        response.add([0]);
        await response.flush();
        // A client reading a full object to reach the requested offset would
        // block here. The frame probe must reject these headers immediately.
        await finish.future;
      } else {
        response.headers.contentType = ContentType.json;
        response.write(
          jsonEncode({
            'data': path == '/healthz'
                ? {'fixture_mode': true}
                : {
                    'download_url': origin
                        .resolve('/v1/media/blob/download/opaque')
                        .toString(),
                  },
          }),
        );
      }
      try {
        await response.close();
      } on IOException {
        /* Probe disconnected. */
      }
    });
    final api = ImApi(baseUri: origin, allowFixture: true);
    final client = HttpClient();
    final source = await api.openFixtureVideo(
      const Session('token', 'device', DeviceStatus.active),
      item,
    );
    addTearDown(() async {
      finish.complete();
      client.close(force: true);
      await source.close();
      await upstream.close(force: true);
      api.close();
    });
    final request = await client.getUrl(firstFrameProbeUri(source.url));
    request.headers.set(HttpHeaders.rangeHeader, 'bytes=${item.size - 2}-');
    Future<void> readCover() async {
      final response = await request.close();
      await response.drain<void>();
    }

    await expectLater(
      readCover().timeout(const Duration(seconds: 3)),
      throwsA(isA<IOException>()),
    );
    expect(
      range,
      'bytes=${7 * (videoChunkSize + attachmentTagSize)}-${item.ciphertextSize - 1}',
    );
    expect(paths, contains('/v1/media/attachments/video/preview'));
    expect(paths, isNot(contains('/v1/media/attachments/video/download')));
  });
}
