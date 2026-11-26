import 'dart:io';
import 'dart:math';

import 'fixture_attachment.dart';

/// Adapts authenticated plaintext ranges to the native player's HTTP transport.
class FixtureVideoSource {
  FixtureVideoSource._(this.url, this._server, this._closeUpstream);

  final Uri url;
  final HttpServer _server;
  final void Function() _closeUpstream;
  bool _closed = false;

  static Future<FixtureVideoSource> open(
    FixtureAttachment item,
    String token,
    Stream<List<int>> Function(int start, int end) bytes,
    void Function() closeUpstream,
  ) async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final url = Uri.parse('http://127.0.0.1:${server.port}/$token');
    server.listen((request) async {
      final response = request.response;
      try {
        if (request.headers.value(HttpHeaders.hostHeader) != url.authority ||
            request.uri.path != url.path ||
            request.uri.hasQuery ||
            !['GET', 'HEAD'].contains(request.method)) {
          response.statusCode = HttpStatus.notFound;
          return;
        }
        final range = request.headers.value(HttpHeaders.rangeHeader);
        final bounds = _bounds(range, item.size);
        response.headers.set(HttpHeaders.acceptRangesHeader, 'bytes');
        response.headers.set(HttpHeaders.cacheControlHeader, 'no-store');
        if (bounds == null) {
          response.statusCode = HttpStatus.requestedRangeNotSatisfiable;
          response.headers.set(
            HttpHeaders.contentRangeHeader,
            'bytes */${item.size}',
          );
          return;
        }
        final (start, end) = bounds;
        response.headers.set(HttpHeaders.contentTypeHeader, item.type!);
        response.contentLength = end - start + 1;
        response.bufferOutput = false;
        if (range != null) {
          response.statusCode = HttpStatus.partialContent;
          response.headers.set(
            HttpHeaders.contentRangeHeader,
            'bytes $start-$end/${item.size}',
          );
        }
        if (request.method == 'GET')
          await response.addStream(bytes(start, end));
      } on Exception {
        // A canceled, truncated or unauthenticated range ends the response.
      } finally {
        try {
          await response.close();
        } on Exception {
          // The native player may have canceled the request while seeking.
        }
      }
    });
    return FixtureVideoSource._(url, server, closeUpstream);
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _closeUpstream();
    await _server.close(force: true);
  }
}

(int, int)? _bounds(String? header, int size) {
  if (header == null) return (0, size - 1);
  final match = RegExp(r'^bytes=(\d*)-(\d*)$').firstMatch(header);
  if (match == null) return null;
  final from = match[1]!;
  final to = match[2]!;
  if (from.isEmpty && to.isEmpty) return null;
  final first = from.isEmpty ? 0 : int.tryParse(from);
  final last = to.isEmpty ? 0 : int.tryParse(to);
  if (first == null || last == null) return null;
  final start = from.isEmpty ? max(0, size - last) : first;
  final end = from.isNotEmpty && to.isNotEmpty ? min(last, size - 1) : size - 1;
  return start <= end ? (start, end) : null;
}
